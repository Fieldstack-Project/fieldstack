import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { readHistory } from '../backup/service';
import { resolveDataPaths } from '../config/data-paths';
import { main as cliMain, parseArgs } from './fieldstack';

// ── fieldstack backup / verify / restore (단계 12, SQLite) ─────────────
// 미리보기(--dry-run)와 --yes 없는 실행은 아무것도 바꾸지 않고, 복원한 DB·첨부는 원본과 같다.

const REPO = path.resolve(__dirname, '..', '..', '..', '..');
const CORE = path.join(__dirname, '..', 'migrations', 'core');

let tmp: string;
let srcEnv: NodeJS.ProcessEnv;
let dstEnv: NodeJS.ProcessEnv;
let out: string[];
let restoreConsole: () => void;
const receipt = crypto.randomBytes(5000);

async function sqlite(file: string) {
  const { SqliteProvider } = await import('@fieldstack/core');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new SqliteProvider({ connectionString: file });
  await db.connect();
  return db;
}

beforeAll(async () => {
  out = [];
  const spies = (['log', 'info', 'warn', 'error'] as const).map((m) =>
    vi.spyOn(console, m).mockImplementation((...args: unknown[]) => {
      out.push(args.map(String).join(' '));
    }),
  );
  restoreConsole = () => spies.forEach((sp) => sp.mockRestore());
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-backup-cli-'));
  srcEnv = { FIELDSTACK_DATA_DIR: path.join(tmp, 'src'), PORT: '1' };
  dstEnv = { FIELDSTACK_DATA_DIR: path.join(tmp, 'dst'), PORT: '1' };
  const paths = resolveDataPaths({ env: srcEnv, cwd: tmp });
  const db = await sqlite(paths.defaultSqliteFile);
  const { FileMigrationRunner } = await import('@fieldstack/core');
  await new FileMigrationRunner(db, 'core', CORE).run();
  await new FileMigrationRunner(db, 'ledger', path.join(REPO, 'modules', 'ledger', 'backend', 'migrations')).run();
  const userId = crypto.randomUUID();
  await db.query('INSERT INTO users (id, email, password_hash) VALUES ($1, $2, $3)', [userId, 'cli@example.test', 'x']);
  await db.query(
    'INSERT INTO ledger_entries (id, user_id, date, amount, type, description, receipt_path) VALUES ($1, $2, $3, $4, $5, $6, $7)',
    [crypto.randomUUID(), userId, '2026-12-01', '4321.50', 'expense', '명령줄 시험', 'uploads/ledger/receipts/r.jpg'],
  );
  await db.disconnect();
  fs.mkdirSync(path.join(paths.uploadsDir, 'ledger', 'receipts'), { recursive: true });
  fs.writeFileSync(path.join(paths.uploadsDir, 'ledger', 'receipts', 'r.jpg'), receipt);
  fs.writeFileSync(paths.lockFile, '{}');
  fs.writeFileSync(paths.configFile, JSON.stringify({ db: { provider: 'sqlite' } }));
}, 60_000);

afterAll(() => {
  restoreConsole();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('명령줄 백업·복원', () => {
  it('인자', () => {
    expect(parseArgs(['restore', 'a.tar.gz', '--dry-run', '--attachments', 'local'])).toMatchObject({ command: 'restore', target: 'a.tar.gz', dryRun: true, attachments: 'local' });
    expect(parseArgs(['backup', '--list'])).toMatchObject({ command: 'backup', list: true });
    expect(() => parseArgs(['restore', 'a', '--attachments', 'cloud'])).toThrow();
    expect(() => parseArgs(['backup', 'extra'])).toThrow();
  });

  it('backup → verify → restore --dry-run → (--yes 없이 멈춤) → restore --yes', async () => {
    const code = await cliMain(['backup'], srcEnv, tmp);
    if (code !== 0) throw new Error(out.join('\n'));
    const backupDir = path.join(tmp, 'src', 'backups', 'app');
    const file = fs.readdirSync(backupDir).find((n) => n.endsWith('.tar.gz'))!;
    expect(file).toBeTruthy();
    const full = path.join(backupDir, file);
    expect(await cliMain(['backup', '--list'], srcEnv, tmp)).toBe(0);
    expect(await cliMain(['verify', full], srcEnv, tmp)).toBe(0);

    const broken = path.join(tmp, 'broken.tar.gz');
    const bytes = fs.readFileSync(full);
    bytes[bytes.length - 40] = bytes[bytes.length - 40]! ^ 0xff;
    fs.writeFileSync(broken, bytes);
    expect(await cliMain(['verify', broken], srcEnv, tmp)).toBe(1);

    // 미리보기·--yes 없음: 대상 데이터 폴더에 아무것도 생기지 않음
    expect(await cliMain(['restore', full, '--dry-run'], dstEnv, tmp)).toBe(0);
    expect(await cliMain(['restore', full], dstEnv, tmp)).toBe(2);
    const dst = resolveDataPaths({ env: dstEnv, cwd: tmp });
    expect(fs.existsSync(dst.lockFile)).toBe(false);
    expect(fs.existsSync(dst.defaultSqliteFile)).toBe(false);

    expect(await cliMain(['restore', full, '--yes'], dstEnv, tmp)).toBe(0);
    const db = await sqlite(dst.defaultSqliteFile);
    try {
      const rows = await db.query<{ amount: unknown; email: string }>('SELECT l.amount, u.email FROM ledger_entries l JOIN users u ON u.id = l.user_id');
      expect(rows.map((r) => [Number(r.amount).toFixed(2), r.email])).toEqual([['4321.50', 'cli@example.test']]);
    } finally {
      await db.disconnect();
    }
    expect(fs.readFileSync(path.join(dst.uploadsDir, 'ledger', 'receipts', 'r.jpg')).equals(receipt)).toBe(true);
    expect(fs.existsSync(dst.lockFile)).toBe(true);
    // DB 설정이 없던 새 환경은 백업과 같은 SQLite를 따름
    expect(JSON.parse(fs.readFileSync(dst.configFile, 'utf8'))).toMatchObject({ db: { provider: 'sqlite' } });
    expect(readHistory(dst)[0]).toMatchObject({ type: 'restore', status: 'ok', trigger: 'cli-restore' });

    // 이미 쓰는 환경에 다시 복원: 먼저 지금 상태를 자동 백업, 예전 DB 파일은 옆에 남김
    expect(await cliMain(['restore', full, '--yes'], dstEnv, tmp)).toBe(0);
    const hist = readHistory(dst);
    expect(hist[0]).toMatchObject({ type: 'restore', status: 'ok' });
    expect(hist[1]).toMatchObject({ type: 'backup', status: 'ok', trigger: 'pre-restore' });
    expect(fs.readdirSync(dst.dbDir).some((n) => n.includes('.before-restore-'))).toBe(true);
    expect(out.join('\n')).not.toContain('secret.key 내용');
  }, 60_000);
});
