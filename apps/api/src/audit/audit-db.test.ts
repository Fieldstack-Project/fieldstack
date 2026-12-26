import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import type { DbProvider } from '@fieldstack/core' with { 'resolution-mode': 'import' };

import type { HistoryEntry } from '../backup/service';
import { CORE_TABLES } from '../setup/reset-tables';
import { createTestPg, pgliteProvider } from '../test-support/pglite-db';
import { AuditLogService } from './service';

// ── 감사 로그·세션 끊기 — DB마다 같은 결과 (5부 F4) ──────────────────
// PostgreSQL(PGlite) · SQLite · 실제 PostgreSQL(TEST_POSTGRES_URL이 있을 때)

const CORE_MIGRATIONS = path.join(__dirname, '..', 'migrations', 'core');
const TEST_POSTGRES_URL = process.env['TEST_POSTGRES_URL'];
const USER = '0b6f1b9e-1111-4222-8333-444455556666';
const OTHER = '0b6f1b9e-9999-4222-8333-444455556666';
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-audit-'));

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

async function migrate(db: DbProvider): Promise<void> {
  const { FileMigrationRunner } = await import('@fieldstack/core');
  await new FileMigrationRunner(db, 'core', CORE_MIGRATIONS).run();
  await db.query('INSERT INTO users (id, email, password_hash) VALUES ($1, $2, $3)', [USER, 'Owner@Example.test', 'x']);
  await db.query('INSERT INTO users (id, email, password_hash) VALUES ($1, $2, $3)', [OTHER, 'other@example.test', 'x']);
}

type Opened = { db: DbProvider; close(): Promise<void> };

const providers: { name: string; skip: boolean; open(): Promise<Opened> }[] = [
  {
    name: 'PostgreSQL (PGlite)',
    skip: false,
    open: async () => {
      const pg = await createTestPg();
      const db = pgliteProvider(pg);
      await db.connect();
      return { db, close: async () => pg.close() };
    },
  },
  {
    name: 'SQLite',
    skip: false,
    open: async () => {
      const { SqliteProvider } = await import('@fieldstack/core');
      const db = new SqliteProvider({ connectionString: path.join(tmpRoot, `audit-${Date.now()}-${Math.random().toString(36).slice(2)}.db`) });
      await db.connect();
      return { db, close: async () => db.disconnect() };
    },
  },
  {
    name: 'PostgreSQL (실제 서버, TEST_POSTGRES_URL)',
    skip: !TEST_POSTGRES_URL,
    open: async () => {
      const { PostgresProvider } = await import('@fieldstack/core');
      // 시험마다 새 DB를 만들고 끝나면 지운다 (주어진 DB의 기존 표는 건드리지 않음)
      const admin = new PostgresProvider({ connectionString: TEST_POSTGRES_URL ?? '' });
      await admin.connect();
      const name = `fs_f4_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      await admin.query(`CREATE DATABASE ${name}`);
      const url = new URL(TEST_POSTGRES_URL ?? '');
      url.pathname = `/${name}`;
      const db = new PostgresProvider({ connectionString: url.toString() });
      await db.connect();
      const v = await db.query<{ v: string }>("SELECT current_setting('server_version') AS v");
      console.log(`[audit-db] 실제 PostgreSQL ${v[0]?.v}`);
      return {
        db,
        close: async () => {
          await db.disconnect();
          await admin.query(`DROP DATABASE IF EXISTS ${name}`);
          await admin.disconnect();
        },
      };
    },
  },
];

async function withDb(open: () => Promise<Opened>, fn: (db: DbProvider) => Promise<void>): Promise<void> {
  const o = await open();
  try {
    await migrate(o.db);
    await fn(o.db);
  } finally {
    await o.close();
  }
}

function history(over: Partial<HistoryEntry>): HistoryEntry {
  return {
    id: 'b-1',
    type: 'backup',
    trigger: 'manual',
    status: 'ok',
    startedAt: '2026-12-20T00:00:00.000Z',
    finishedAt: '2026-12-20T00:00:05.000Z',
    file: 'fieldstack-backup-20261220-000000-abcd.tar.gz',
    sizeBytes: 10,
    files: 0,
    error: null,
    warnings: [],
    pruned: [],
    ...over,
  };
}

describe.each(providers)('감사 로그·세션 — $name', ({ skip, open }) => {
  it.skipIf(skip)('세션: 확인할 때마다 세션 줄을 보고, 리프레시해도 세션 id가 같고, 다른 기기만 끊을 수 있다', async () => {
    await withDb(open, async (db) => {
      const { JwtSessionManagerImpl } = await import('@fieldstack/core');
      const jwt = new JwtSessionManagerImpl(db, 'test-access', 'test-refresh');
      const s1 = '11111111-1111-4111-8111-111111111111';
      const s2 = '22222222-2222-4222-8222-222222222222';
      const s3 = '33333333-3333-4333-8333-333333333333';
      const a = await jwt.issueTokens({ userId: USER, sessionId: s1 });
      const b = await jwt.issueTokens({ userId: USER, sessionId: s2 });
      const c = await jwt.issueTokens({ userId: OTHER, sessionId: s3 });
      expect(await jwt.verifyAccessToken(a.accessToken)).toEqual({ userId: USER, sessionId: s1 });

      // 리프레시: 같은 세션 id, 예전 리프레시 토큰은 다시 못 씀
      const a2 = await jwt.rotateRefreshToken(a.refreshToken);
      expect(await jwt.verifyAccessToken(a2.accessToken)).toEqual({ userId: USER, sessionId: s1 });
      expect(await jwt.verifyAccessToken(a.accessToken)).toEqual({ userId: USER, sessionId: s1 }); // 15분 안: 같은 세션이라 통함
      await expect(jwt.rotateRefreshToken(a.refreshToken)).rejects.toThrow('Invalid refresh token');

      // 다른 기기만 끊기: s1은 남고 s2는 바로 막힘, 다른 사용자(s3)는 그대로
      expect(await jwt.revokeUserSessions(USER, s1)).toBe(1);
      expect(await jwt.verifyAccessToken(a2.accessToken)).toEqual({ userId: USER, sessionId: s1 });
      await expect(jwt.verifyAccessToken(b.accessToken)).rejects.toThrow('Session revoked');
      await expect(jwt.rotateRefreshToken(b.refreshToken)).rejects.toThrow('Invalid refresh token');
      expect(await jwt.verifyAccessToken(c.accessToken)).toEqual({ userId: OTHER, sessionId: s3 });

      // 모두 끊기
      expect(await jwt.revokeUserSessions(USER)).toBe(1);
      await expect(jwt.verifyAccessToken(a2.accessToken)).rejects.toThrow('Session revoked');
      expect(await jwt.revokeUserSessions(USER)).toBe(0);

      // 로그아웃(세션 하나)도 access 토큰을 바로 막는다
      await jwt.revokeSession(s3);
      await expect(jwt.verifyAccessToken(c.accessToken)).rejects.toThrow('Session revoked');
    });
  }, 60_000);

  it.skipIf(skip)('세션: 비활성 계정은 세션 줄이 남아 있어도 access 확인·리프레시가 막히고, 리프레시는 그 세션을 지운다', async () => {
    await withDb(open, async (db) => {
      const { JwtSessionManagerImpl } = await import('@fieldstack/core');
      const jwt = new JwtSessionManagerImpl(db, 'test-access', 'test-refresh');
      const s1 = '44444444-4444-4444-8444-444444444444';
      const s2 = '55555555-5555-4555-8555-555555555555';
      const a = await jwt.issueTokens({ userId: USER, sessionId: s1 });
      const o = await jwt.issueTokens({ userId: OTHER, sessionId: s2 });

      await db.query('UPDATE users SET is_active = $1 WHERE id = $2', [false, USER]);
      await expect(jwt.verifyAccessToken(a.accessToken)).rejects.toThrow('Account is disabled');
      expect(await jwt.verifyAccessToken(o.accessToken)).toEqual({ userId: OTHER, sessionId: s2 }); // 다른 사용자는 그대로

      // 다시 켜면 (세션 줄이 남아 있으므로) 다시 통한다
      await db.query('UPDATE users SET is_active = $1 WHERE id = $2', [true, USER]);
      expect(await jwt.verifyAccessToken(a.accessToken)).toEqual({ userId: USER, sessionId: s1 });

      // 비활성일 때 리프레시하면 막히고 그 세션은 지워진다 → 다시 켜도 그 토큰들은 못 씀
      await db.query('UPDATE users SET is_active = $1 WHERE id = $2', [false, USER]);
      await expect(jwt.rotateRefreshToken(a.refreshToken)).rejects.toThrow('Account is disabled');
      await db.query('UPDATE users SET is_active = $1 WHERE id = $2', [true, USER]);
      await expect(jwt.rotateRefreshToken(a.refreshToken)).rejects.toThrow('Invalid refresh token');
      await expect(jwt.verifyAccessToken(a.accessToken)).rejects.toThrow('Session revoked');
    });
  }, 60_000);

  it.skipIf(skip)('남기기·최신순·페이지·거르기(동작·분류·사용자·기간·결과)', async () => {
    await withDb(open, async (db) => {
      let clock = new Date('2026-12-01T00:00:00.000Z');
      const audit = new AuditLogService(db, () => clock);
      const at = (iso: string) => new Date(iso);
      await audit.record({ action: 'auth.login', actor: { userId: USER, email: 'Owner@Example.test' }, ip: '127.0.0.1', userAgent: 'UA', detail: '비밀번호', at: at('2026-12-01T01:00:00.000Z') });
      await audit.record({ action: 'auth.login', result: 'failure', actor: { userId: null, email: 'nobody@example.test' }, detail: '비밀번호 틀림', at: at('2026-12-02T01:00:00.000Z') });
      await audit.record({ action: 'admin.pin.verify', result: 'failure', actor: { userId: USER, email: 'Owner@Example.test' }, at: at('2026-12-03T01:00:00.000Z') });
      await audit.record({ action: 'admin.user.delete', actor: { userId: USER, email: 'Owner@Example.test' }, target: `user:${OTHER} other@example.test`, at: at('2026-12-04T01:00:00.000Z') });
      await audit.record({ action: 'auth.logout', actor: { userId: OTHER, email: 'other_x@example.test' }, at: at('2026-12-05T01:00:00.000Z') });

      const all = await audit.list();
      expect(all.total).toBe(5);
      expect(all.items.map((i) => i.action)).toEqual(['auth.logout', 'admin.user.delete', 'admin.pin.verify', 'auth.login', 'auth.login']);
      expect(all.items[4]).toMatchObject({ actorId: USER, actorEmail: 'Owner@Example.test', ip: '127.0.0.1', userAgent: 'UA', result: 'success', detail: '비밀번호' });

      const p2 = await audit.list({ page: 2, pageSize: 2 });
      expect(p2).toMatchObject({ total: 5, page: 2, pageSize: 2 });
      expect(p2.items.map((i) => i.action)).toEqual(['admin.pin.verify', 'auth.login']);

      expect((await audit.list({ action: 'auth.login' })).total).toBe(2);
      expect((await audit.list({ category: 'auth' })).total).toBe(3);
      expect((await audit.list({ category: 'pin' })).items.map((i) => i.action)).toEqual(['admin.pin.verify']);
      expect((await audit.list({ result: 'failure' })).total).toBe(2);
      // 사용자: 이메일 일부(대소문자 무시) 또는 id. LIKE 특수문자(_)는 글자 그대로
      expect((await audit.list({ actor: 'owner@' })).total).toBe(3);
      expect((await audit.list({ actor: OTHER })).total).toBe(1);
      expect((await audit.list({ actor: 'other_x' })).total).toBe(1);
      expect((await audit.list({ actor: 'r_x' })).total).toBe(1);
      expect((await audit.list({ actor: 'er%' })).total).toBe(0);
      // 기간: from 포함, to 제외
      const range = await audit.list({ from: '2026-12-02T01:00:00.000Z', to: '2026-12-04T01:00:00.000Z' });
      expect(range.items.map((i) => i.action)).toEqual(['admin.pin.verify', 'auth.login']);
      expect((await audit.list({ from: '2026-12-03T10:00:00+09:00' })).total).toBe(3);

      // 보관 기간: 365일 지난 줄만 지움
      clock = new Date('2027-12-03T00:00:00.000Z');
      expect(await audit.prune()).toBe(2);
      expect((await audit.list()).total).toBe(3);
    });
  }, 60_000);

  it.skipIf(skip)('백업 기록은 같은 기록을 두 번 넣지 않고, 기록이 실패해도 던지지 않는다', async () => {
    await withDb(open, async (db) => {
      const audit = new AuditLogService(db, () => new Date('2026-12-26T00:00:00.000Z'));
      const by = { userId: USER, email: 'Owner@Example.test' };
      const entries = [
        history({ id: 'b-1', by }),
        history({ id: 'restore-x', type: 'restore', trigger: 'admin-restore', finishedAt: '2026-12-21T00:00:00.000Z', by }),
        history({ id: 'failed-y', status: 'failed', trigger: 'scheduled', file: null, finishedAt: '2026-12-22T00:00:00.000Z', error: { code: 'BACKUP_FAILED', message: '디스크 가득', hint: '' } }),
        history({ id: 'old', finishedAt: '2025-01-01T00:00:00.000Z' }), // 보관 기간 밖 — 옮기지 않음
      ];
      await audit.syncHistory(entries);
      await audit.syncHistory(entries);
      await audit.recordHistory(entries[0]!);
      const page = await audit.list();
      expect(page.total).toBe(3);
      expect(page.items.map((i) => [i.action, i.result, i.actorEmail])).toEqual([
        ['backup.create', 'failure', null],
        ['backup.restore', 'success', 'Owner@Example.test'],
        ['backup.create', 'success', 'Owner@Example.test'],
      ]);
      expect(page.items[0]?.detail).toContain('예약');
      expect(page.items[0]?.detail).toContain('BACKUP_FAILED');
      expect(page.items[2]?.target).toBe('backup:fieldstack-backup-20261220-000000-abcd.tar.gz');

      // 줄바꿈은 한 줄로, 긴 세부는 자름
      await audit.record({ action: 'admin.reset.partial', detail: `a\nb${'x'.repeat(900)}` });
      const [row] = (await audit.list({ action: 'admin.reset.partial' })).items;
      expect(row?.detail?.startsWith('a b')).toBe(true);
      expect(row?.detail?.length).toBe(500);

      // 표가 없어도(초기화 직후 등) 던지지 않음
      await db.query('DROP TABLE audit_log');
      await expect(audit.record({ action: 'auth.logout' })).resolves.toBeUndefined();
    });
  }, 60_000);
});

describe('세션 확인 — DB 장애', () => {
  it('DB에 물어볼 수 없으면 서명·만료만 보고 통과시킨다 (장애 때 모두 로그아웃되지 않게), 다시 되면 끊긴 세션은 막힌다', async () => {
    const pg = await createTestPg();
    const real = pgliteProvider(pg);
    await real.connect();
    let broken = false;
    const db: DbProvider = {
      ...real,
      query: async (sql, params) => {
        if (broken) throw new Error('connect ECONNREFUSED');
        return real.query(sql, params);
      },
    };
    try {
      await migrate(db);
      const { JwtSessionManagerImpl } = await import('@fieldstack/core');
      const jwt = new JwtSessionManagerImpl(db, 'test-access', 'test-refresh');
      const sid = '44444444-4444-4444-8444-444444444444';
      const t = await jwt.issueTokens({ userId: USER, sessionId: sid });
      await jwt.revokeSession(sid);
      broken = true;
      expect(await jwt.verifyAccessToken(t.accessToken)).toEqual({ userId: USER, sessionId: sid });
      await expect(jwt.verifyAccessToken('not-a-jwt')).rejects.toThrow();
      broken = false;
      await expect(jwt.verifyAccessToken(t.accessToken)).rejects.toThrow('Session revoked');
    } finally {
      await pg.close();
    }
  }, 60_000);
});

describe('초기화 표 목록', () => {
  it('Core 마이그레이션이 만드는 표는 모두 완전 초기화 목록(CORE_TABLES)에 있다', () => {
    const created = new Set<string>();
    for (const file of fs.readdirSync(CORE_MIGRATIONS).filter((f) => f.endsWith('.sql')).sort()) {
      const sql = fs.readFileSync(path.join(CORE_MIGRATIONS, file), 'utf-8').replace(/--[^\n]*/g, '');
      for (const m of sql.matchAll(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["`]?([A-Za-z_][A-Za-z0-9_]*)/gi)) created.add(m[1]!);
      // 나중 마이그레이션이 지운 표(017 whitelist_rules)는 목록에 없어도 된다
      for (const m of sql.matchAll(/DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?["`]?([A-Za-z_][A-Za-z0-9_]*)/gi)) created.delete(m[1]!);
    }
    expect(created.has('audit_log')).toBe(true);
    expect([...created].filter((t) => !(CORE_TABLES as readonly string[]).includes(t))).toEqual([]);
  });
});
