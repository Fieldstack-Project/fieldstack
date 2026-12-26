// ── 백업 묶음 안 목록 (manifest.json) ──────────────────────────
//
// 묶음 안 배치:
//   fieldstack-backup.json        묶음 머리 (형식·ID·만든 시각 — 맨 앞, 작음)
//   db/fieldstack.db              SQLite: 실행 중 일관된 사본 (VACUUM INTO)
//   db/postgres/<표>.jsonl        PostgreSQL: 표마다 첫 줄 열 이름, 다음 줄부터 행(값은 PostgreSQL 글자 표현 그대로)
//   config/fieldstack.config.json 설정 파일 (DB 비밀번호는 지움)
//   files/<저장소 ID>/<키>        첨부 파일 내용 (로컬·NAS·S3 모두)
//   manifest.json                 맨 끝: 위 모든 항목의 크기·SHA-256, 표별 행 수, 첨부 목록, 키 안내

export const BACKUP_FORMAT = 'fieldstack-backup';
export const BACKUP_FORMAT_VERSION = 1;
export const HEADER_ENTRY = 'fieldstack-backup.json';
export const MANIFEST_ENTRY = 'manifest.json';
export const SQLITE_ENTRY = 'db/fieldstack.db';
export const PG_ENTRY_PREFIX = 'db/postgres/';
export const CONFIG_ENTRY = 'config/fieldstack.config.json';
/** 키 파일 (기본은 넣지 않음 — "키도 넣기"를 켰을 때만) */
export const SECRET_KEY_ENTRY = 'keys/secret.key';
export const JWT_KEY_ENTRY = 'keys/jwt.key';
export const FILES_PREFIX = 'files/';

export type BackupTrigger = 'manual' | 'scheduled' | 'cli' | 'pre-restore';

export interface BackupHeader {
  format: typeof BACKUP_FORMAT;
  formatVersion: number;
  id: string;
  createdAt: string;
}

export interface ManifestFile {
  /** 모듈 표에 들어 있는 값 (file:<uuid> 또는 예전 uploads/…). 로컬 폴더에만 있고 표에 없는 파일은 null */
  ref: string | null;
  /** 백업할 때 들어 있던 저장소 */
  backendId: string;
  backendKind: 'local' | 'nas' | 's3';
  key: string;
  size: number;
  sha256: string;
  /** 묶음 안 위치 */
  entry: string;
  module: string | null;
  kind: string | null;
}

export interface ManifestMissingFile {
  ref: string | null;
  backendId: string;
  key: string;
  reason: string;
}

export interface ManifestKeyNote {
  name: string;
  /** 이 백업에 들어 있는지 */
  included: boolean;
  /** 지금 어디서 오는지 (env·file·none) */
  source: string;
  /** 복원할 환경의 키가 같은지 확인하는 지문 (키 자체가 아님, 없으면 null) */
  fingerprint: string | null;
  /** 없으면 생기는 일 */
  ifMissing: string;
}

export interface BackupManifest {
  format: typeof BACKUP_FORMAT;
  formatVersion: number;
  id: string;
  createdAt: string;
  finishedAt: string;
  trigger: BackupTrigger;
  app: { version: string; release: Record<string, string> | null; node: string; platform: string };
  modules: { name: string; version: string; enabled: boolean }[];
  db: {
    provider: 'sqlite' | 'postgres';
    serverVersion: string | null;
    /** 적용된 마이그레이션 (적용 순서). sha256은 백업할 때 이 프로그램에 있던 파일 내용 (없으면 null) */
    migrations: { module: string; filename: string; sha256: string | null }[];
    tables: { name: string; rows: number }[];
    /** 설치 ID (system_settings.install_id) */
    installId: string | null;
    method: string;
  };
  config: { included: boolean; removed: string[] };
  storage: {
    backends: { id: string; kind: 'local' | 'nas' | 's3'; name: string; location: string; files: number; bytes: number }[];
    rules: { scope: string; backendId: string }[];
  };
  files: ManifestFile[];
  missingFiles: ManifestMissingFile[];
  totals: { files: number; fileBytes: number; tableRows: number };
  keys: ManifestKeyNote[];
  /** 묶음 안 모든 항목 (manifest.json 자신 빼고) */
  entries: { path: string; size: number; sha256: string }[];
  warnings: string[];
}

/** 묶음 옆에 두는 요약 (<묶음>.json) — 목록을 빨리 보여 주는 데만 씀. 진짜 확인은 묶음 안 manifest로. */
export interface BackupSidecar {
  format: typeof BACKUP_FORMAT;
  id: string;
  file: string;
  createdAt: string;
  finishedAt: string;
  trigger: BackupTrigger;
  sizeBytes: number;
  archiveSha256: string;
  appVersion: string;
  dbProvider: 'sqlite' | 'postgres';
  files: number;
  fileBytes: number;
  tableRows: number;
  missingFiles: number;
  warnings: string[];
}

export function filesEntry(backendId: string, key: string): string {
  return `${FILES_PREFIX}${backendId}/${key}`;
}
