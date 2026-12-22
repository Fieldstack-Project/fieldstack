import fs from 'node:fs';

import crypto from 'node:crypto';

import {
  PRIVATE_FILE_MODE,
  findLegacyData,
  pickReadable,
  writeFileAtomic,
  type LegacyFinding,
} from '../config/data-paths';
import { getSettings, parseConfigFile, readConfigFile, type FileConfig } from '../config/settings';

// 설치 상태(installed.lock)와 설정 파일(fieldstack.config.json)은 데이터 루트 아래에 둔다
// (config/data-paths.ts). 예전 버전이 저장소 루트에 만든 파일이 있으면 읽기만 하고,
// 옮기거나 지우거나 덮어쓰지 않는다. 옮기는 것은 이전 도구(`fieldstack migrate-data`)가 하고,
// 옮긴 뒤(데이터 루트에 legacy-migration.json)에는 예전 위치를 읽지 않는다.

function paths() {
  return getSettings().paths;
}

// ── 설치 완료 여부 ─────────────────────────────────────────────

export interface InstallState {
  installed: boolean;
  /** 설치 표시 파일이 있는 곳: 데이터 루트, 예전 위치(저장소 루트), 또는 없음 */
  location: 'data-dir' | 'legacy' | null;
  lockFile: string | null;
}

export function getInstallState(): InstallState {
  const p = paths();
  const picked = pickReadable(p.lockFile, p.legacy.lockFile, p.legacyRetired);
  return picked
    ? { installed: true, location: picked.location, lockFile: picked.path }
    : { installed: false, location: null, lockFile: null };
}

export function isInstalled(): boolean {
  return getInstallState().installed;
}

/**
 * 데이터 루트에 설치 표시를 쓴다 (예전 위치에는 쓰지 않음).
 * 내용은 JSON(설치 시각·설치 ID)이지만, 설치 여부는 파일이 있는지만 본다 (예전 표시는 시각 문자열).
 */
export function markInstalled(installId?: string): void {
  const body = { installedAt: new Date().toISOString(), ...(installId ? { installId } : {}) };
  writeFileAtomic(paths().lockFile, JSON.stringify(body, null, 2));
}

/** 데이터 루트의 설치 표시만 지운다. 예전 위치의 파일은 건드리지 않는다. */
export function clearInstalled(): void {
  const { lockFile } = paths();
  if (fs.existsSync(lockFile)) fs.unlinkSync(lockFile);
}

/** 예전 위치에 남은 데이터 (시작 로그·초기화 차단에 사용) */
export function getLegacyData(): LegacyFinding[] {
  return findLegacyData(paths());
}

// ── fieldstack.config.json — DB 설정 영속화 ──────────────────

export interface FieldstackConfig {
  db: {
    provider: 'postgres' | 'sqlite';
    url?: string;
    sqlitePath?: string;
  };
  installedAt: string;
  /** 이 설정을 쓴 설치 시도의 ID (중간에 끊긴 설치를 "기존 데이터"와 구분하는 데 씀) */
  installId?: string;
}

/** 데이터 루트의 설정 파일만 읽는다 (덮어쓰기 전에 다른 키를 보존하려고). */
function readDataDirConfig(): FileConfig | null {
  const { configFile } = paths();
  if (!fs.existsSync(configFile)) return null;
  const { config, error } = parseConfigFile(configFile);
  if (error) {
    throw new Error(`설정 파일을 읽을 수 없어 덮어쓰지 않습니다 (${configFile}): ${error}`);
  }
  return config;
}

/**
 * 설치 마법사가 정한 DB 설정을 데이터 루트의 설정 파일에 쓴다.
 * 이미 파일이 있으면 server 등 다른 설정은 그대로 둔다.
 */
export function writeConfig(config: FieldstackConfig): void {
  const existing = readDataDirConfig() ?? {};
  const merged: Record<string, unknown> = { ...existing, db: config.db, installedAt: config.installedAt };
  if (config.installId) merged['installId'] = config.installId;
  else delete merged['installId'];
  // DB 비밀번호가 들어갈 수 있으므로 소유자만 읽게 쓴다 (비밀값을 파일 밖으로 빼는 일은 다음 단계 검토).
  writeFileAtomic(paths().configFile, JSON.stringify(merged, null, 2), { mode: PRIVATE_FILE_MODE });
}

export function readConfig(): FieldstackConfig | null {
  const { config } = readConfigFile(paths());
  if (!config?.db?.provider) return null;
  return {
    db: { provider: config.db.provider, url: config.db.url, sqlitePath: config.db.sqlitePath },
    installedAt: config.installedAt ?? '',
  };
}

/**
 * 완전 초기화: 데이터 루트 설정 파일에서 설치 마법사가 쓴 값(db, installedAt)만 지운다.
 * 사람이 넣은 server 설정 등이 남아 있으면 파일은 남긴다. 예전 위치 파일은 건드리지 않는다.
 */
export function clearConfig(): void {
  const { configFile } = paths();
  if (!fs.existsSync(configFile)) return;
  let existing: FileConfig | null = null;
  try {
    existing = readDataDirConfig();
  } catch {
    existing = null;
  }
  if (!existing) {
    fs.unlinkSync(configFile);
    return;
  }
  const rest: Record<string, unknown> = { ...existing };
  delete rest['db'];
  delete rest['installedAt'];
  delete rest['installId'];
  if (Object.keys(rest).length === 0) {
    fs.unlinkSync(configFile);
  } else {
    writeFileAtomic(configFile, JSON.stringify(rest, null, 2), { mode: PRIVATE_FILE_MODE });
  }
}

// ── 설치 진행 기록 (setup-state.json) ─────────────────────────
//
// 설치 시도마다 ID를 정해 데이터 루트에 적어 두고, 관리자를 만들 때 같은 ID를 DB에도 적는다.
// 설치가 중간에 끊겨 다시 시도할 때 "DB에 계정이 있다"가 이 시도에서 만든 것인지,
// 원래 쓰던 데이터인지 이 ID로 구분한다. 설치가 끝나면 지운다.

export interface SetupState {
  attemptId: string;
  startedAt: string;
  updatedAt: string;
  /** 마지막으로 끝낸 단계 */
  lastStep: string | null;
}

export function readSetupState(): SetupState | null {
  const file = paths().setupStateFile;
  if (!fs.existsSync(file)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf-8')) as Partial<SetupState>;
    if (typeof raw.attemptId !== 'string' || raw.attemptId.length === 0) return null;
    return {
      attemptId: raw.attemptId,
      startedAt: typeof raw.startedAt === 'string' ? raw.startedAt : '',
      updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
      lastStep: typeof raw.lastStep === 'string' ? raw.lastStep : null,
    };
  } catch {
    return null;
  }
}

/** 진행 중인 설치 시도가 있으면 그 ID를 이어 쓰고, 없으면 새로 만든다. */
export function beginSetupAttempt(): SetupState {
  const existing = readSetupState();
  if (existing) return existing;
  const now = new Date().toISOString();
  const state: SetupState = { attemptId: crypto.randomUUID(), startedAt: now, updatedAt: now, lastStep: null };
  writeFileAtomic(paths().setupStateFile, JSON.stringify(state, null, 2));
  return state;
}

export function recordSetupStep(state: SetupState, step: string): SetupState {
  const next = { ...state, lastStep: step, updatedAt: new Date().toISOString() };
  writeFileAtomic(paths().setupStateFile, JSON.stringify(next, null, 2));
  return next;
}

export function clearSetupState(): void {
  const file = paths().setupStateFile;
  if (fs.existsSync(file)) fs.unlinkSync(file);
}
