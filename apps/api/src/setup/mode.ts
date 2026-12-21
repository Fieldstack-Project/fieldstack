import fs from 'node:fs';

import { findLegacyData, pickReadable, writeFileAtomic, type LegacyFinding } from '../config/data-paths';
import { getSettings, parseConfigFile, readConfigFile, type FileConfig } from '../config/settings';
import { formatLogLine } from '../logging/format';

// 설치 상태(installed.lock)와 설정 파일(fieldstack.config.json)은 데이터 루트 아래에 둔다
// (config/data-paths.ts). 예전 버전이 저장소 루트에 만든 파일이 있으면 읽기만 하고,
// 옮기거나 지우거나 덮어쓰지 않는다 (이전 도구는 6단계).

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
  const picked = pickReadable(p.lockFile, p.legacy.lockFile);
  return picked
    ? { installed: true, location: picked.location, lockFile: picked.path }
    : { installed: false, location: null, lockFile: null };
}

export function isInstalled(): boolean {
  return getInstallState().installed;
}

/** 데이터 루트에 설치 표시를 쓴다 (예전 위치에는 쓰지 않음). */
export function markInstalled(): void {
  writeFileAtomic(paths().lockFile, new Date().toISOString());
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
  const merged = { ...existing, db: config.db, installedAt: config.installedAt };
  writeFileAtomic(paths().configFile, JSON.stringify(merged, null, 2));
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
  if (Object.keys(rest).length === 0) {
    fs.unlinkSync(configFile);
  } else {
    writeFileAtomic(configFile, JSON.stringify(rest, null, 2));
  }
}

// ── 서버 재시작 ──────────────────────────────────────────────
// PM2/Docker/tsx watch 등 프로세스 매니저가 exit(0)을 감지해 자동 재시작한다.

export function scheduleRestart(delayMs = 500): void {
  console.log(formatLogLine('setup', `Server restart scheduled in ${delayMs}ms`));
  setTimeout(() => {
    console.log(formatLogLine('setup', 'Exiting for restart.'));
    process.exit(0);
  }, delayMs);
}
