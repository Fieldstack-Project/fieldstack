import fs from 'node:fs';
import path from 'node:path';

import type { DbProvider } from '@fieldstack/core' with { 'resolution-mode': 'import' };

import { findLegacyData, type DataPaths } from '../config/data-paths';
import { parseConfigFile } from '../config/settings';
import { isMissingTableError } from './db-errors';

// ── "설치 표시 없음 + 기존 데이터 있음" 찾기 ────────────────────
//
// installed.lock이 없으면 설치 마법사가 열린다. 그런데 설치 표시만 사라지고(파일 삭제·볼륨 일부만 복원 등)
// 데이터는 남아 있으면, 마법사가 새 관리자를 만들어 기존 설치를 새 설치로 바꿔 버릴 수 있다.
// 그래서 마법사가 관리자를 만들기 전에 아래 흔적을 찾고, 하나라도 있으면 막고 복구 안내를 보여 준다.
//
// 파일 흔적 (서버 시작 때·상태 확인 때):
//   - 데이터 루트 설정 파일의 installedAt (설치 마법사가 끝까지 갔을 때만 씀)
//     단, 지금 진행 중인 설치 시도가 쓴 것(installId가 같음)이면 흔적이 아님
//   - 예전 위치(3단계 이전 버전)의 설정 파일·SQLite 파일·영수증·터널 설정
// DB 흔적 (마법사가 DB에 연결한 뒤):
//   - users 테이블에 계정이 있음 (지금 설치 시도가 만든 것이 아니면)
//   - _migrations에 기능 모듈 기록이 있음 (모듈 마이그레이션은 앱 모드에서만 돌므로, 앱을 쓰던 DB라는 뜻)

export type EvidenceKind =
  | 'config-installed'
  | 'legacy-config'
  | 'legacy-sqlite'
  | 'legacy-receipts'
  | 'legacy-tunnel-config'
  | 'db-users'
  | 'db-modules';

export interface Evidence {
  kind: EvidenceKind;
  message: string;
  path?: string;
}

const LEGACY_KIND: Record<string, EvidenceKind | undefined> = {
  config: 'legacy-config',
  sqlite: 'legacy-sqlite',
  receipts: 'legacy-receipts',
  'tunnel-config': 'legacy-tunnel-config',
};

const LEGACY_MESSAGE: Record<string, string> = {
  'legacy-config': '예전 위치에 설정 파일이 있습니다.',
  'legacy-sqlite': '예전 위치에 SQLite DB 파일이 있습니다.',
  'legacy-receipts': '예전 위치에 영수증 파일이 있습니다.',
  'legacy-tunnel-config': '예전 위치에 터널 설정 파일이 있습니다.',
};

/** 설치 표시가 없을 때 남아 있는 파일 흔적. `currentAttemptId`: 지금 진행 중인 설치 시도 ID */
export function findFileEvidence(paths: DataPaths, currentAttemptId: string | null): Evidence[] {
  const found: Evidence[] = [];

  if (fs.existsSync(paths.configFile)) {
    const { config } = parseConfigFile(paths.configFile);
    const ownAttempt =
      currentAttemptId !== null && config?.installId !== undefined && config.installId === currentAttemptId;
    if (config?.installedAt && !ownAttempt) {
      found.push({
        kind: 'config-installed',
        path: paths.configFile,
        message: `설정 파일에 설치 기록(installedAt: ${config.installedAt})이 있는데 설치 표시(installed.lock)가 없습니다.`,
      });
    }
  }

  // 이미 옮긴 뒤면 예전 위치 원본은 흔적으로 보지 않는다 (앱이 더 읽지 않음)
  for (const item of paths.legacyRetired ? [] : findLegacyData(paths)) {
    const kind = LEGACY_KIND[item.kind];
    if (!kind) continue; // 'lock'이 있으면 이미 "설치됨"이라 여기 오지 않음
    found.push({ kind, path: item.path, message: LEGACY_MESSAGE[kind] ?? '예전 위치에 데이터가 있습니다.' });
  }
  return found;
}

export interface DbInspection {
  /** users 테이블의 계정 수 (테이블이 없으면 null) */
  userCount: number | null;
  /** _migrations에 기록된 기능 모듈 (core 제외) */
  modules: string[];
  /** system_settings의 install_id (없으면 null) */
  installId: string | null;
}

async function queryOrNullIfMissing<T>(fn: () => Promise<T>): Promise<T | null> {
  try {
    return await fn();
  } catch (err) {
    if (isMissingTableError(err)) return null;
    throw err;
  }
}

/** DB를 바꾸지 않고 읽기만 해서 기존 데이터가 있는지 본다. 테이블이 없으면 "없음"으로 본다. */
export async function inspectDatabase(db: DbProvider): Promise<DbInspection> {
  const userCount = await queryOrNullIfMissing(async () => {
    const rows = await db.query<{ n: unknown }>('SELECT COUNT(*) AS n FROM users');
    return Number(rows[0]?.n ?? 0);
  });
  const modules =
    (await queryOrNullIfMissing(async () => {
      const rows = await db.query<{ module: unknown }>(
        "SELECT DISTINCT module FROM _migrations WHERE module <> 'core'",
      );
      return rows.map((r) => String(r.module));
    })) ?? [];
  const installId = await queryOrNullIfMissing(async () => {
    const rows = await db.query<{ value: unknown }>(
      "SELECT value FROM system_settings WHERE key = 'install_id'",
    );
    return rows[0] ? String(rows[0].value) : null;
  });
  return { userCount, modules, installId: installId ?? null };
}

export interface DbAssessment {
  /** 기존 데이터 흔적 (있으면 새 관리자를 만들지 않음) */
  evidence: Evidence[];
  /** 지금 설치 시도가 앞서 만든 관리자가 있음 (다시 시도할 때 새 입력으로 바꿔 만듦) */
  ownAttempt: boolean;
}

export function assessDatabase(inspection: DbInspection, attemptId: string): DbAssessment {
  const evidence: Evidence[] = [];
  if (inspection.modules.length > 0) {
    evidence.push({
      kind: 'db-modules',
      message: `DB에 기능 모듈 데이터(${inspection.modules.join(', ')})가 있습니다 — 앱을 쓰던 DB입니다.`,
    });
  }
  const hasUsers = (inspection.userCount ?? 0) > 0;
  const ownAttempt = hasUsers && inspection.installId === attemptId;
  if (hasUsers && !ownAttempt) {
    evidence.push({
      kind: 'db-users',
      message: `DB에 이미 사용자 계정이 ${inspection.userCount}개 있습니다.`,
    });
  }
  return { evidence, ownAttempt: ownAttempt && evidence.length === 0 };
}

/** 사용자에게 보여 줄 복구 안내 (순서대로 해 보면 되는 것) */
export function recoveryGuide(evidence: Evidence[], paths: DataPaths): string[] {
  const steps: string[] = [
    '새 관리자를 만들지 않았고, 데이터는 아무것도 지우거나 바꾸지 않았습니다.',
    `지금 데이터 폴더: ${paths.root} — 원래 쓰던 폴더가 맞는지 확인하세요 (환경변수 FIELDSTACK_DATA_DIR).`,
  ];
  const kinds = new Set(evidence.map((e) => e.kind));
  if (kinds.has('config-installed') || kinds.has('db-users') || kinds.has('db-modules')) {
    steps.push(
      `원래 쓰던 설치라면 백업에서 installed.lock을 데이터 폴더(${path.join(paths.root, 'installed.lock')})에 되돌려 놓은 뒤 이 화면에서 "다시 확인"을 누르세요. 설치 표시가 생기면 기존 계정으로 로그인하는 화면으로 넘어갑니다.`,
    );
  }
  if ([...kinds].some((k) => k.startsWith('legacy-'))) {
    steps.push(
      '예전 버전의 위치에 데이터가 있습니다. 지우지 말고 그대로 두세요. 서버를 멈추고 이전 도구로 미리보기부터 하세요: `pnpm fieldstack migrate-data --dry-run` (Docker는 README의 "예전 버전에서 업데이트할 때"). 미리보기는 아무것도 바꾸지 않고, 실제 실행도 원본을 지우거나 바꾸지 않습니다. 예전 위치의 installed.lock을 백업에서 되돌리면 옮기지 않고 예전 데이터로 이어서 실행할 수도 있습니다.',
    );
  }
  if (kinds.has('db-users') || kinds.has('db-modules')) {
    steps.push('다른(빈) DB에 새로 설치하려면 설치 화면으로 돌아가 다른 DB 연결 정보를 입력하세요.');
  }
  steps.push(
    '정말 처음부터 새로 설치하려면, 먼저 위 파일과 DB를 백업한 뒤 직접 옮기거나 지우고 서버를 다시 시작하세요.',
  );
  return steps;
}

// ── "설치 표시 있음 + SQLite 데이터 없음" ───────────────────────
//
// 설치 표시(installed.lock)는 있는데 SQLite 파일이 없거나, 파일은 있어도 사용자·설치 기록이 없는 빈 DB.
// 그대로 열면 빈 DB로 "설치됨·준비됨"이 되어 아무도 로그인할 수 없고, 오너는 데이터가 사라진 줄 모른다.
// 그래서 앱을 시작하지 않고 오류 화면(설치 마법사도 열지 않음)에 이유와 할 일을 보여 준다.

export const SQLITE_DATA_MISSING = 'SQLITE_DATA_MISSING';

export function sqliteDataMissing(
  reason: 'missing' | 'empty',
  file: string,
  paths: DataPaths,
): { code: string; message: string; hint: string; detail: string; retryable: boolean } {
  const lockFile = path.join(paths.root, 'installed.lock');
  return {
    code: SQLITE_DATA_MISSING,
    message:
      reason === 'missing'
        ? '설치 기록은 있는데 SQLite DB 파일이 없습니다. 빈 DB를 새로 만들지 않고 멈췄습니다.'
        : '설치 기록은 있는데 SQLite DB에 계정·설치 기록이 없습니다(빈 DB). 앱을 시작하지 않고 멈췄습니다.',
    hint: [
      '아무것도 지우거나 바꾸지 않았습니다.',
      `1) 백업에서 DB 파일을 ${file} 에 되돌려 놓으세요. 파일이 바뀌면 "다시 확인"을 누르거나 기다리면 재시작 없이 로그인 화면으로 갑니다.`,
      `2) 데이터 폴더(${paths.root}, FIELDSTACK_DATA_DIR)와 SQLITE_PATH가 원래 쓰던 곳이 맞는지 확인하세요.`,
      '3) 예전 버전에서 올라왔다면 서버를 멈추고 이전 도구로 옮기세요: `pnpm fieldstack migrate-data --dry-run` (리눅스 설치는 `sudo fieldstack migrate-data --dry-run --from <예전 폴더>`, Docker는 README의 "예전 버전에서 업데이트할 때").',
      `4) 정말 처음부터 새로 설치하려면, 데이터 폴더를 백업한 뒤 설치 표시(${lockFile})와 설정 파일(${paths.configFile})을 다른 곳으로 옮기고 "다시 확인"을 누르세요. 설치 화면이 열립니다.`,
    ].join(' '),
    detail: file,
    retryable: true,
  };
}
