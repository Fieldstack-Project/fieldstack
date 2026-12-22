import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { DbProvider } from '@fieldstack/core' with { 'resolution-mode': 'import' };

import { main as cliMain, parseArgs, unreadableDirReason } from '../cli/fieldstack';
import { pickReadable, resolveDataPaths } from '../config/data-paths';
import { loadSettings } from '../config/settings';
import { findFileEvidence, recoveryGuide } from '../setup/existing-data';
import { createTestPg, pgliteProvider, type TestDb } from '../test-support/pglite-db';
import {
  applyMigration,
  legacyReceiptName,
  MigrationError,
  planMigration,
  planSummary,
  readMarker,
  type DbTarget,
  type MigrationOptions,
  type MigrationStep,
} from './legacy-data';

// 예전 설치(프로그램 폴더 안 데이터)를 임시 폴더에 만들고, 이전 도구로 새 데이터 폴더에 옮겨 본다.
//   old/                       예전 프로그램 폴더 (installed.lock, fieldstack.config.json)
//   old/apps/api/              예전 서버 실행 폴더 (tunnel.config.json, data/ledger/receipts, data/database.db)
//   data/                      새 데이터 폴더

let tmp: string;
let oldRoot: string;
let oldWork: string;
let dataDir: string;

function sha(file: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/** 폴더 안 모든 파일의 상대 경로 → 해시 (skip에 적은 최상위 폴더는 뺌) */
function snapshot(dir: string, skip: string[] = []): Record<string, string> {
  const out: Record<string, string> = {};
  if (!fs.existsSync(dir)) return out;
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, e.name);
      const rel = path.relative(dir, full);
      if (skip.some((s) => rel === s || rel.startsWith(s + path.sep))) continue;
      if (e.isDirectory()) walk(full);
      else out[rel] = sha(full);
    }
  };
  walk(dir);
  return out;
}

function write(file: string, content: string | Buffer) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

const RECEIPT_A = Buffer.from('fake-jpeg-A');
const RECEIPT_B = Buffer.from('fake-png-B');
const ORPHAN = Buffer.from('not-in-db');

/** 예전 설치 파일 (DB 제외) */
function makeLegacyFiles(config: object) {
  write(path.join(oldRoot, 'installed.lock'), '2026-04-16T09:41:00.000Z');
  write(path.join(oldRoot, 'fieldstack.config.json'), JSON.stringify(config, null, 2));
  write(path.join(oldWork, 'tunnel.config.json'), JSON.stringify({ mode: 'token', token: 'fake-token' }));
  write(path.join(oldWork, 'data', 'ledger', 'receipts', 'aaaa-1.jpg'), RECEIPT_A);
  write(path.join(oldWork, 'data', 'ledger', 'receipts', 'bbbb-2.png'), RECEIPT_B);
  write(path.join(oldWork, 'data', 'ledger', 'receipts', 'orphan.jpg'), ORPHAN);
}

// 예전 키 모양: 예전 코드는 path.join('data','ledger','receipts', 파일) — Windows에서는 '\'
const KEYS: [string, string | null][] = [
  ['aaaa-1', 'data/ledger/receipts/aaaa-1.jpg'],
  ['bbbb-2', 'data\\ledger\\receipts\\bbbb-2.png'],
  ['cccc-3', '../../etc/passwd'], // 밖을 가리킴 → 거부
  ['dddd-4', 'data/ledger/receipts/../../../secret.txt'], // 밖을 가리킴 → 거부
  ['eeee-5', 'data/ledger/receipts/gone.jpg'], // 파일 없음
  ['ffff-6', 'uploads/ledger/receipts/ffff-6.jpg'], // 이미 새 위치
  ['gggg-7', null],
];

async function seedLedger(db: DbProvider) {
  await db.query(
    'CREATE TABLE ledger_entries (id TEXT PRIMARY KEY, amount INTEGER NOT NULL, receipt_path TEXT, updated_at TEXT)',
  );
  await db.query('CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT)');
  await db.query('INSERT INTO users (id, email) VALUES ($1, $2)', ['u1', 'owner@example.test']);
  for (const [id, key] of KEYS) {
    await db.query('INSERT INTO ledger_entries (id, amount, receipt_path, updated_at) VALUES ($1, $2, $3, $4)', [
      id,
      1000,
      key,
      'T0',
    ]);
  }
}

async function openSqlite(file: string): Promise<DbProvider> {
  const { SqliteProvider } = await import('@fieldstack/core');
  const db = new SqliteProvider({ connectionString: file });
  await db.connect();
  return db;
}

async function keysIn(db: DbProvider): Promise<Record<string, string | null>> {
  const rows = await db.query<{ id: unknown; receipt_path: unknown }>('SELECT id, receipt_path FROM ledger_entries');
  return Object.fromEntries(rows.map((r) => [String(r.id), r.receipt_path === null ? null : String(r.receipt_path)]));
}

function baseOpts(env: NodeJS.ProcessEnv = {}): MigrationOptions {
  return {
    env: { FIELDSTACK_DATA_DIR: dataDir, ...env },
    cwd: tmp,
    legacyProjectRoot: oldRoot,
    home: path.join(tmp, 'home'),
  };
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-migrate-'));
  oldRoot = path.join(tmp, 'old');
  oldWork = path.join(oldRoot, 'apps', 'api');
  dataDir = path.join(tmp, 'data');
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('legacyReceiptName — 예전 키 검사', () => {
  it('예전 영수증 폴더 바로 아래 파일만 받는다', () => {
    expect(legacyReceiptName('data/ledger/receipts/a.jpg')).toBe('a.jpg');
    expect(legacyReceiptName('data\\ledger\\receipts\\a.jpg')).toBe('a.jpg');
    expect(legacyReceiptName('./data/ledger/receipts/a.jpg')).toBe('a.jpg');
    expect(legacyReceiptName('data/ledger/receipts/../a.jpg')).toBeNull();
    expect(legacyReceiptName('data/ledger/receipts/sub/a.jpg')).toBeNull();
    expect(legacyReceiptName('data/ledger/receipts/..')).toBeNull();
    expect(legacyReceiptName('data/ledger/receipts/')).toBeNull();
    expect(legacyReceiptName('data/ledger/receipts/C:x')).toBeNull();
    expect(legacyReceiptName('/etc/passwd')).toBeNull();
    expect(legacyReceiptName('C:\\Windows\\win.ini')).toBeNull();
    expect(legacyReceiptName('../data/ledger/receipts/a.jpg')).toBeNull();
  });
});

describe('SQLite 예전 설치 이전', () => {
  const legacySqlite = () => path.join(oldWork, 'data', 'database.db');

  beforeEach(async () => {
    makeLegacyFiles({ db: { provider: 'sqlite' }, installedAt: '2026-04-16T09:41:00.000Z' });
    const db = await openSqlite(legacySqlite());
    await seedLedger(db);
    await db.disconnect();
  });

  it('미리보기만 하면 아무것도 바뀌지 않는다 (원본·데이터 폴더 모두)', async () => {
    const before = snapshot(oldRoot);
    const plan = await planMigration(baseOpts());
    expect(snapshot(oldRoot)).toEqual(before);
    expect(fs.existsSync(dataDir)).toBe(false);

    const s = planSummary(plan);
    expect(plan.db.location).toBe('legacy-sqlite');
    expect(s.conflicts).toHaveLength(0);
    expect(s.toCopy.map((f) => f.kind).sort()).toEqual(
      ['config', 'lock', 'receipt', 'receipt', 'receipt', 'sqlite', 'tunnel-config'].sort(),
    );
    expect(plan.keyChanges.map((k) => k.id).sort()).toEqual(['aaaa-1', 'bbbb-2']);
    expect(plan.keysAlreadyNew).toBe(1);
    expect(plan.keyIssues.map((k) => [k.id, k.reason]).sort()).toEqual([
      ['cccc-3', 'outside'],
      ['dddd-4', 'outside'],
      ['eeee-5', 'missing-file'],
    ]);
  });

  it('CLI --dry-run도 아무것도 바꾸지 않는다', async () => {
    const before = snapshot(oldRoot);
    const code = await cliMain(['migrate-data', '--dry-run', '--from', oldRoot], { FIELDSTACK_DATA_DIR: dataDir, PORT: '1' }, tmp);
    expect(code).toBe(0);
    expect(snapshot(oldRoot)).toEqual(before);
    expect(fs.existsSync(dataDir)).toBe(false);
  });

  it('옮기면 파일·DB가 새 위치에 오고, 원본은 그대로이며, 앱이 새 위치만 읽는다', async () => {
    const before = snapshot(oldRoot);
    const originalDbHash = sha(legacySqlite());
    const result = await applyMigration(await planMigration(baseOpts()));

    expect(result.status).toBe('done');
    expect(result.keysChanged).toBe(2);
    expect(snapshot(oldRoot)).toEqual(before); // 원본 보존 (SQLite 원본 포함)
    expect(sha(legacySqlite())).toBe(originalDbHash);

    // 파일: 내용이 원본과 같음
    expect(sha(path.join(dataDir, 'installed.lock'))).toBe(sha(path.join(oldRoot, 'installed.lock')));
    expect(sha(path.join(dataDir, 'fieldstack.config.json'))).toBe(sha(path.join(oldRoot, 'fieldstack.config.json')));
    expect(sha(path.join(dataDir, 'tunnel.config.json'))).toBe(sha(path.join(oldWork, 'tunnel.config.json')));
    const receiptsDir = path.join(dataDir, 'uploads', 'ledger', 'receipts');
    expect(fs.readdirSync(receiptsDir).sort()).toEqual(['aaaa-1.jpg', 'bbbb-2.png', 'orphan.jpg']);
    expect(fs.readFileSync(path.join(receiptsDir, 'aaaa-1.jpg'))).toEqual(RECEIPT_A);

    // DB: 새 위치 사본의 키만 바뀜, 거부·없는 키는 그대로, 다른 값(updated_at 등)은 그대로
    const newDbFile = path.join(dataDir, 'db', 'fieldstack.db');
    const newDb = await openSqlite(newDbFile);
    const keys = await keysIn(newDb);
    const users = await newDb.query('SELECT COUNT(*) AS n FROM users');
    const stamps = await newDb.query<{ updated_at: unknown }>('SELECT DISTINCT updated_at FROM ledger_entries');
    await newDb.disconnect();
    expect(keys).toEqual({
      'aaaa-1': 'uploads/ledger/receipts/aaaa-1.jpg',
      'bbbb-2': 'uploads/ledger/receipts/bbbb-2.png',
      'cccc-3': '../../etc/passwd',
      'dddd-4': 'data/ledger/receipts/../../../secret.txt',
      'eeee-5': 'data/ledger/receipts/gone.jpg',
      'ffff-6': 'uploads/ledger/receipts/ffff-6.jpg',
      'gggg-7': null,
    });
    expect(Number(users[0]?.n)).toBe(1);
    expect(stamps.map((r) => r.updated_at)).toEqual(['T0']);
    expect(fs.existsSync(`${newDbFile}-wal`)).toBe(false);
    // 원본 DB는 바이트까지 그대로 (위 해시 비교) — 열면 -wal·-shm이 생기므로 열어 보지 않는다

    // 새 키는 데이터 폴더 기준 경로 (가계부 모듈 ReceiptFiles 규칙 — receipt-files.test.ts)
    expect(fs.existsSync(path.join(dataDir, ...String(keys['bbbb-2']).split('/')))).toBe(true);

    // 백업·기록
    expect(result.backupDir && fs.existsSync(path.join(result.backupDir, 'plan.json'))).toBe(true);
    expect(result.backupDir && sha(path.join(result.backupDir, 'sqlite', 'database.db'))).toBe(originalDbHash);
    const marker = readMarker(result.markerFile);
    expect(marker?.keysChanged).toBe(2);
    expect(fs.existsSync(path.join(dataDir, '.migrate-staging'))).toBe(false);
    expect(fs.existsSync(path.join(dataDir, '.migrate-data.lock'))).toBe(false);

    // 앱 설정: 새 위치만 읽음 (예전 위치는 "옮김"으로 보고 더 읽지 않음)
    const settings = loadSettings({ env: { FIELDSTACK_DATA_DIR: dataDir }, cwd: oldWork, projectRoot: oldRoot });
    expect(settings.paths.legacyRetired).toBe(true);
    expect(settings.configFile.location).toBe('data-dir');
    expect(settings.sqlitePath.value).toBe(newDbFile);
    expect(settings.sqliteLocation).toBe('data-dir');
  });

  it('다시 실행해도 중복이 생기지 않는다 (이미 옮긴 것은 건너뜀)', async () => {
    await applyMigration(await planMigration(baseOpts()));
    const afterFirst = snapshot(dataDir, ['backups']);
    const backups = fs.readdirSync(path.join(dataDir, 'backups'));

    const plan2 = await planMigration(baseOpts());
    expect(planSummary(plan2).toCopy).toHaveLength(0);
    expect(planSummary(plan2).conflicts).toHaveLength(0);
    expect(plan2.keyChanges).toHaveLength(0);
    expect(plan2.files.find((f) => f.kind === 'sqlite')?.action).toBe('already-migrated');
    const result2 = await applyMigration(plan2);
    expect(result2.status).toBe('nothing-to-do');
    expect(snapshot(dataDir, ['backups'])).toEqual(afterFirst);
    expect(fs.readdirSync(path.join(dataDir, 'backups'))).toEqual(backups);
  });

  it.each<MigrationStep>(['backup', 'copy', 'verify', 'switch-db', 'switch-files', 'finish'])(
    '"%s" 단계에서 실패하면 전환 전 상태로 남고, 다시 실행하면 끝까지 된다',
    async (failStep) => {
      const oldBefore = snapshot(oldRoot);
      const plan = await planMigration(baseOpts());
      const err = await applyMigration(plan, {
        onStep: (s) => {
          if (s === failStep) throw new Error(`테스트 실패: ${s}`);
        },
      }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(MigrationError);

      // 데이터 폴더에는 백업·실패 기록만 남고 (앱이 읽는 파일은 하나도 없음), 원본은 그대로
      expect(snapshot(dataDir, ['backups'])).toEqual({});
      expect(snapshot(oldRoot)).toEqual(oldBefore);
      const settings = loadSettings({ env: { FIELDSTACK_DATA_DIR: dataDir }, cwd: oldWork, projectRoot: oldRoot });
      expect(settings.paths.legacyRetired).toBe(false);
      expect(settings.configFile.location).toBe('legacy');
      expect(settings.sqliteLocation).toBe('legacy');

      // 다시 실행
      const retry = await applyMigration(await planMigration(baseOpts()));
      expect(retry.status).toBe('done');
      expect(retry.keysChanged).toBe(2);
      expect(fs.readdirSync(path.join(dataDir, 'uploads', 'ledger', 'receipts')).sort()).toEqual([
        'aaaa-1.jpg',
        'bbbb-2.png',
        'orphan.jpg',
      ]);
    },
  );

  it('새 위치에 다른 파일이 있으면 충돌로 멈추고 아무것도 쓰지 않는다', async () => {
    write(path.join(dataDir, 'installed.lock'), '{"installedAt":"other"}');
    const before = snapshot(dataDir);
    const plan = await planMigration(baseOpts());
    const conflicts = planSummary(plan).conflicts;
    expect(conflicts.map((c) => c.kind)).toEqual(['lock']);
    const err = await applyMigration(plan).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MigrationError);
    expect((err as MigrationError).code).toBe('CONFLICT');
    expect(snapshot(dataDir)).toEqual(before);
  });

  it('새 데이터 폴더에 이미 다른 SQLite DB가 있으면 덮어쓰지 않는다', async () => {
    const other = await openSqlite(path.join(dataDir, 'db', 'fieldstack.db'));
    await other.query('CREATE TABLE x (id INTEGER)');
    await other.disconnect();
    const plan = await planMigration(baseOpts());
    expect(planSummary(plan).conflicts.map((c) => c.kind)).toEqual(['sqlite']);
  });

  it('미리보기 뒤에 원본이 바뀌면 멈추고 되돌린다', async () => {
    const plan = await planMigration(baseOpts());
    write(path.join(oldWork, 'data', 'ledger', 'receipts', 'aaaa-1.jpg'), 'changed');
    const err = await applyMigration(plan).catch((e: unknown) => e);
    expect((err as MigrationError).code).toBe('SOURCE_CHANGED');
    expect(snapshot(dataDir, ['backups'])).toEqual({});
  });

  it('예전 DB에 아직 합쳐지지 않은 기록(-wal)이 있어도 빠짐없이 옮긴다', async () => {
    // 서버가 비정상 종료돼 -wal이 남은 상태를 만든다: 연결을 연 채로 파일을 복사
    fs.rmSync(legacySqlite());
    const live = path.join(tmp, 'live', 'database.db');
    const db = await openSqlite(live);
    await seedLedger(db);
    await db.query('INSERT INTO users (id, email) VALUES ($1, $2)', ['u2', 'second@example.test']);
    expect(fs.existsSync(`${live}-wal`)).toBe(true);
    fs.copyFileSync(live, legacySqlite());
    fs.copyFileSync(`${live}-wal`, `${legacySqlite()}-wal`);
    await db.disconnect();

    const plan = await planMigration(baseOpts());
    expect(plan.files.some((f) => f.kind === 'sqlite-wal' && f.action === 'copy')).toBe(true);
    expect(plan.keyChanges).toHaveLength(2);
    const before = snapshot(oldRoot);
    await applyMigration(plan);
    expect(snapshot(oldRoot)).toEqual(before);
    const newDbFile = path.join(dataDir, 'db', 'fieldstack.db');
    expect(fs.existsSync(`${newDbFile}-wal`)).toBe(false);
    const moved = await openSqlite(newDbFile);
    const users = await moved.query('SELECT COUNT(*) AS n FROM users');
    expect(Number(users[0]?.n)).toBe(2);
    expect((await keysIn(moved))['aaaa-1']).toBe('uploads/ledger/receipts/aaaa-1.jpg');
    await moved.disconnect();
  });

  it('CLI: 지정한 예전 폴더를 읽지 못하면 "옮길 것 없음"이 아니라 오류', async () => {
    const env = { FIELDSTACK_DATA_DIR: dataDir, PORT: '1' };
    expect(await cliMain(['migrate-data', '--dry-run', '--from', path.join(tmp, 'no-such-dir')], env, tmp)).toBe(1);
    const notDir = path.join(tmp, 'a-file');
    fs.writeFileSync(notDir, 'x');
    expect(await cliMain(['migrate-data', '--from', notDir], env, tmp)).toBe(1);
    expect(await cliMain(['migrate-data', '--from', oldRoot, '--from-workdir', path.join(tmp, 'nope')], env, tmp)).toBe(1);
    expect(fs.existsSync(dataDir)).toBe(false);
    expect(unreadableDirReason(oldRoot)).toBeNull();
  });

  it('CLI 실제 실행 → 다시 실행은 "옮길 것 없음"', async () => {
    const env = { FIELDSTACK_DATA_DIR: dataDir, PORT: '1' };
    expect(await cliMain(['migrate-data', '--from', oldRoot], env, tmp)).toBe(0);
    expect(fs.existsSync(path.join(dataDir, 'legacy-migration.json'))).toBe(true);
    expect(await cliMain(['migrate-data', '--from', oldRoot], env, tmp)).toBe(0);
  });
});

describe('PostgreSQL 예전 설치 이전 (DB는 그대로, 영수증 키만 고침)', () => {
  let pgDb: TestDb;
  let checker: TestDb; // 확인용 연결 (도구가 연결을 끊어도 계속 씀)
  const opened: DbTarget[] = [];
  const openDb = async (t: DbTarget): Promise<DbProvider> => {
    opened.push(t);
    if (t.provider !== 'postgres') throw new Error('postgres expected');
    await pgDb.connect();
    return pgDb;
  };
  const url = 'postgresql://fs:fake-password@127.0.0.1:1/fieldstack';

  beforeEach(async () => {
    opened.length = 0;
    pgDb = pgliteProvider(await createTestPg());
    checker = pgliteProvider(pgDb.pg);
    await checker.connect();
    await seedLedger(checker);
    makeLegacyFiles({ db: { provider: 'postgres', url }, installedAt: '2026-04-16T09:41:00.000Z' });
  });

  afterEach(async () => {
    await pgDb.pg.close();
  });

  it('미리보기는 DB를 바꾸지 않고, 비밀번호를 내보이지 않는다', async () => {
    const before = await keysIn(checker);
    const plan = await planMigration({ ...baseOpts(), openDb });
    expect(await keysIn(checker)).toEqual(before);
    expect(plan.db.location).toBe('postgres');
    expect(plan.db.label).not.toContain('fake-password');
    expect(opened[0]).toEqual({ provider: 'postgres', url });
    expect(plan.keyChanges).toHaveLength(2);
  });

  it('옮기면 키를 고치고 백업(receipt-keys.json)을 남기며, 다시 실행해도 그대로다', async () => {
    const result = await applyMigration(await planMigration({ ...baseOpts(), openDb }), { openDb });
    expect(result.keysChanged).toBe(2);
    const keys = await keysIn(checker);
    expect(keys['aaaa-1']).toBe('uploads/ledger/receipts/aaaa-1.jpg');
    expect(keys['bbbb-2']).toBe('uploads/ledger/receipts/bbbb-2.png');
    expect(keys['cccc-3']).toBe('../../etc/passwd');
    const backup = JSON.parse(fs.readFileSync(path.join(result.backupDir ?? '', 'receipt-keys.json'), 'utf-8')) as {
      id: string;
      from: string;
    }[];
    expect(backup.find((b) => b.id === 'bbbb-2')?.from).toBe('data\\ledger\\receipts\\bbbb-2.png');
    // plan.json에도 비밀번호 없음
    expect(fs.readFileSync(path.join(result.backupDir ?? '', 'plan.json'), 'utf-8')).not.toContain('fake-password');

    const again = await applyMigration(await planMigration({ ...baseOpts(), openDb }), { openDb });
    expect(again.status).toBe('nothing-to-do');
    expect(await keysIn(checker)).toEqual(keys);
  });

  it('DB 키를 고친 뒤 파일 전환에서 실패하면 키를 되돌린다', async () => {
    const before = await keysIn(checker);
    const err = await applyMigration(await planMigration({ ...baseOpts(), openDb }), {
      openDb,
      onStep: (s) => {
        if (s === 'switch-files') throw new Error('boom');
      },
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MigrationError);
    expect((err as MigrationError).rolledBack.join(' ')).toContain('되돌림');
    expect(await keysIn(checker)).toEqual(before);
    expect(snapshot(dataDir, ['backups'])).toEqual({});

    const retry = await applyMigration(await planMigration({ ...baseOpts(), openDb }), { openDb });
    expect(retry.keysChanged).toBe(2);
  });

  it('DB에 연결하지 못하면 실제 실행을 하지 않는다', async () => {
    const plan = await planMigration({
      ...baseOpts(),
      openDb: async () => {
        throw new Error('connect ECONNREFUSED postgresql://fs:fake-password@127.0.0.1:1/x');
      },
    });
    expect(plan.db.error).toBeDefined();
    expect(plan.db.error).not.toContain('fake-password');
    const err = await applyMigration(plan).catch((e: unknown) => e);
    expect((err as MigrationError).code).toBe('DB_ERROR');
    expect(fs.existsSync(dataDir)).toBe(false);
  });
});

describe('옮긴 뒤에는 예전 위치를 읽지 않음', () => {
  it('데이터 폴더의 설치 표시를 지워도(완전 초기화) 예전 installed.lock으로 되살아나지 않는다', async () => {
    makeLegacyFiles({ db: { provider: 'postgres' } });
    write(path.join(dataDir, 'legacy-migration.json'), JSON.stringify({ version: 1, migratedAt: 'x', files: [] }));
    const paths = resolveDataPaths({ env: { FIELDSTACK_DATA_DIR: dataDir }, cwd: oldWork, projectRoot: oldRoot });
    expect(paths.legacyRetired).toBe(true);
    expect(pickReadable(paths.lockFile, paths.legacy.lockFile, paths.legacyRetired)).toBeNull();
    expect(pickReadable(paths.lockFile, paths.legacy.lockFile)).not.toBeNull();
    // "복구 필요" 판단에서도 예전 위치 원본을 흔적으로 보지 않는다
    expect(findFileEvidence(paths, null).filter((e) => e.kind.startsWith('legacy-'))).toEqual([]);
    const notRetired = { ...paths, legacyRetired: false };
    expect(findFileEvidence(notRetired, null).some((e) => e.kind.startsWith('legacy-'))).toBe(true);
    expect(recoveryGuide(findFileEvidence(notRetired, null), notRetired).join(' ')).toContain('migrate-data --dry-run');
  });
});

describe('CLI 인자', () => {
  it('읽는다', () => {
    expect(parseArgs(['migrate-data', '--dry-run', '--from', '/old'])).toMatchObject({
      command: 'migrate-data',
      dryRun: true,
      from: '/old',
    });
    expect(() => parseArgs(['migrate-data', '--from'])).toThrow();
    expect(() => parseArgs(['migrate-data', '--what'])).toThrow();
  });

  it('예전 데이터가 없으면 "옮길 것 없음"이고 아무것도 만들지 않는다', async () => {
    fs.mkdirSync(oldRoot, { recursive: true }); // 폴더는 있지만 예전 파일이 없음 (폴더가 없으면 오류 — 위 테스트)
    const code = await cliMain(['migrate-data', '--from', oldRoot], { FIELDSTACK_DATA_DIR: dataDir, PORT: '1', DB_PROVIDER: 'sqlite' }, tmp);
    expect(code).toBe(0);
    expect(fs.existsSync(dataDir)).toBe(false);
  });
});
