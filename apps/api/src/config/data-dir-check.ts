import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { DataPaths } from './data-paths';
import { getSettings } from './settings';

// ── 데이터 폴더 쓰기 확인 ──────────────────────────────────────
//
// 시작할 때(그리고 관리 상태 화면을 열 때) 데이터 루트에 실제로 파일을 만들고 지워 본다.
// 못 쓰면 서버를 "오류" 상태로 두고 이유와 할 일을 알려 준다 — 설치 단계까지 가서야
// EACCES로 드러나지 않게 (예: Railway 볼륨은 root 소유인데 이미지는 node 사용자로 돎).

export const DATA_DIR_NOT_WRITABLE = 'DATA_DIR_NOT_WRITABLE';

export interface WriteProblem {
  path: string;
  /** EACCES·EPERM·EROFS·ENOSPC·ENOTDIR 등 (없으면 UNKNOWN) */
  code: string;
}

export interface DataDirCheck {
  root: string;
  writable: boolean;
  problems: WriteProblem[];
  checkedAt: string;
}

export interface DataDirCheckOptions {
  /** SQLite 파일 경로 (SQLite를 쓰면 그 파일과 폴더도 쓸 수 있어야 함) */
  sqliteFile?: string | null;
}

function errCode(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return typeof code === 'string' && code ? code : 'UNKNOWN';
}

/** 폴더에 임시 파일을 만들고 지워 본다 */
function probeDir(dir: string): WriteProblem | null {
  const probe = path.join(dir, `.fieldstack-write-test-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  try {
    fs.writeFileSync(probe, 'ok', { flag: 'wx' });
  } catch (err) {
    return { path: dir, code: errCode(err) };
  }
  try {
    fs.unlinkSync(probe);
  } catch (err) {
    return { path: dir, code: errCode(err) };
  }
  return null;
}

function isDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * 데이터 루트(없으면 만들어 봄)와 이미 있는 하위 폴더(db·uploads·modules·backups),
 * 이미 있는 설정·설치 파일, SQLite 파일이 쓸 수 있는지 본다.
 */
export function checkDataDirWritable(paths: DataPaths, opts: DataDirCheckOptions = {}): DataDirCheck {
  const problems: WriteProblem[] = [];
  const checkedAt = new Date().toISOString();

  try {
    fs.mkdirSync(paths.root, { recursive: true });
  } catch (err) {
    problems.push({ path: paths.root, code: errCode(err) });
    return { root: paths.root, writable: false, problems, checkedAt };
  }
  if (!isDir(paths.root)) {
    problems.push({ path: paths.root, code: 'ENOTDIR' });
    return { root: paths.root, writable: false, problems, checkedAt };
  }

  const dirs = [paths.root, paths.dbDir, paths.uploadsDir, paths.modulesDir, path.join(paths.root, 'backups')];
  const sqliteFile = opts.sqliteFile && opts.sqliteFile !== ':memory:' ? opts.sqliteFile : null;
  if (sqliteFile) dirs.push(path.dirname(sqliteFile));
  const seen = new Set<string>();
  for (const dir of dirs) {
    const key = path.resolve(dir);
    if (seen.has(key)) continue;
    seen.add(key);
    if (dir !== paths.root && !isDir(dir)) continue; // 없는 하위 폴더는 나중에 만든다 (루트에 쓸 수 있으면 됨)
    const problem = probeDir(dir);
    if (problem) problems.push(problem);
  }

  const files = [paths.lockFile, paths.configFile, paths.setupStateFile, paths.tunnelConfigFile];
  if (sqliteFile) files.push(sqliteFile, `${sqliteFile}-wal`);
  for (const file of files) {
    if (!fs.existsSync(file)) continue;
    try {
      fs.accessSync(file, fs.constants.W_OK);
    } catch (err) {
      problems.push({ path: file, code: errCode(err) });
    }
  }

  return { root: paths.root, writable: problems.length === 0, problems, checkedAt };
}

/** 지금 설정(데이터 루트·SQLite 파일)으로 쓰기 확인 */
export function checkCurrentDataDir(): DataDirCheck {
  const settings = getSettings();
  return checkDataDirWritable(settings.paths, {
    sqliteFile: settings.dbProvider.value === 'sqlite' ? settings.sqlitePath.value : null,
  });
}

export interface ProcessUser {
  name: string | null;
  uid: number | null;
  gid: number | null;
  /** root(uid 0)인지. Windows에서는 알 수 없음(null) */
  isRoot: boolean | null;
}

export function currentUser(): ProcessUser {
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  const gid = typeof process.getgid === 'function' ? process.getgid() : null;
  let name: string | null = null;
  try {
    name = os.userInfo().username;
  } catch {
    name = null; // 컨테이너에서 uid에 이름이 없을 수 있음
  }
  return { name, uid, gid, isRoot: uid === null ? null : uid === 0 };
}

export type RuntimeKind = 'container' | 'systemd' | 'direct';

export interface RuntimeKindInfo {
  kind: RuntimeKind;
  /** 무엇을 보고 정했는지 */
  reason: string;
  /** 알아본 호스팅 서비스 (지금은 Railway만) */
  platform: 'railway' | null;
}

/** 실행 방식: 운영 이미지(FIELDSTACK_RUNTIME=container) / systemd 서비스(INVOCATION_ID) / 직접 실행 */
export function detectRuntimeKind(env: NodeJS.ProcessEnv = process.env): RuntimeKindInfo {
  const platform = env['RAILWAY_ENVIRONMENT_NAME'] || env['RAILWAY_PROJECT_ID'] ? 'railway' : null;
  if (env['FIELDSTACK_RUNTIME'] === 'container') {
    return { kind: 'container', reason: 'FIELDSTACK_RUNTIME=container (운영 이미지)', platform };
  }
  if (fs.existsSync('/.dockerenv')) {
    return { kind: 'container', reason: '/.dockerenv 있음', platform };
  }
  if (env['INVOCATION_ID']) {
    return { kind: 'systemd', reason: 'systemd 서비스(INVOCATION_ID)', platform };
  }
  return { kind: 'direct', reason: '컨테이너·systemd 표시 없음', platform };
}

const CODE_TEXT: Record<string, string> = {
  EACCES: '권한 없음',
  EPERM: '권한 없음',
  EROFS: '읽기 전용 파일 시스템',
  ENOSPC: '디스크 공간 없음',
  EDQUOT: '디스크 할당량 초과',
  ENOTDIR: '폴더가 아니라 파일임',
  EEXIST: '같은 이름의 파일이 있음',
  ENOENT: '상위 폴더가 없음',
  EBUSY: '사용 중',
};

export function describeWriteCode(code: string): string {
  return CODE_TEXT[code] ?? code;
}

/**
 * 쓰기 실패를 오류 상태(4단계 오류 화면 틀)로 바꾼다: 이유 + 실행 환경에 맞는 할 일.
 */
export function dataDirFailure(
  check: DataDirCheck,
  ctx: { user?: ProcessUser; runtime?: RuntimeKindInfo } = {},
): { code: string; message: string; hint: string; detail: string; retryable: boolean } {
  const user = ctx.user ?? currentUser();
  const runtime = ctx.runtime ?? detectRuntimeKind();
  const codes = new Set(check.problems.map((p) => p.code));
  const who = `${user.name ?? '(이름 없음)'}${user.uid !== null ? `, uid ${user.uid}` : ''}`;
  const hints: string[] = [];

  if (codes.has('EACCES') || codes.has('EPERM')) {
    hints.push(`이 프로그램을 실행하는 사용자(${who})가 데이터 폴더(${check.root})에 쓸 권한이 없습니다.`);
    if (runtime.platform === 'railway') {
      hints.push('Railway 볼륨은 root 소유입니다 — 서비스 변수에 RAILWAY_RUN_UID=0을 넣고 다시 배포하세요 (deploy/railway/README.md).');
    } else if (runtime.kind === 'container') {
      hints.push(
        '컨테이너의 /data 볼륨·바인드 마운트 소유자를 컨테이너 사용자(이미지 기본 node, uid 1000)로 맞추세요. 예: 호스트에서 `sudo chown -R 1000:1000 <호스트 폴더>`. 이름 있는 볼륨은 처음 만들 때 이미지의 /data 소유권을 따릅니다.',
      );
    } else if (runtime.kind === 'systemd') {
      hints.push(
        '리눅스 직접 설치라면 `sudo chown -R fieldstack:fieldstack /var/lib/fieldstack`로 소유자를 맞추고, 서비스 설정(ReadWritePaths)에 데이터 폴더가 있는지 확인하세요 (deploy/linux/README.md).',
      );
    } else {
      hints.push('폴더 권한을 고치거나, FIELDSTACK_DATA_DIR를 이 사용자가 쓸 수 있는 폴더로 정하세요.');
    }
  }
  if (codes.has('EROFS')) hints.push('읽기 전용으로 붙은 디스크·볼륨입니다. 쓰기 가능하게 다시 붙이세요.');
  if (codes.has('ENOSPC') || codes.has('EDQUOT')) hints.push('디스크가 가득 찼습니다. 공간을 비우세요.');
  if (codes.has('ENOTDIR') || codes.has('EEXIST')) {
    hints.push('데이터 폴더 자리에 같은 이름의 파일이 있습니다. FIELDSTACK_DATA_DIR 경로를 확인하세요.');
  }
  if (codes.has('ENOENT')) hints.push('데이터 폴더의 상위 폴더가 없습니다. 경로(FIELDSTACK_DATA_DIR)를 확인하세요.');
  if (hints.length === 0) hints.push('데이터 폴더 권한과 디스크 상태를 확인하세요.');
  hints.push('고치면 저절로 다시 확인합니다 (서버를 다시 켤 필요 없음). 데이터는 지우거나 바꾸지 않았습니다.');

  return {
    code: DATA_DIR_NOT_WRITABLE,
    message: '데이터 폴더에 쓸 수 없습니다.',
    hint: hints.join(' '),
    detail: check.problems.map((p) => `${p.path}: ${p.code} (${describeWriteCode(p.code)})`).join('; '),
    retryable: true,
  };
}
