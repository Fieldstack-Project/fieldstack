import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { DbProvider } from '@fieldstack/core' with { 'resolution-mode': 'import' };

import type { HistoryEntry } from '../backup/service';
import { createTestPg, pgliteProvider } from '../test-support/pglite-db';
import { migrateLocalPrefs, readPrefs, writePrefs } from '../user-prefs';

import { BACKUP_FAILED, IMPORT_RESULT, notifyBackupHistory, registerCoreEvents, syncBackupFailures } from './core-events';
import { MAX_PER_USER, NotificationService } from './service';

// ── 알림함·개인 설정 (단계 13) — SQLite 와 PostgreSQL(PGlite) 에서 같은 시나리오 ──

const CORE = path.resolve(__dirname, '..', 'migrations', 'core');
const ADMIN_A = '11111111-1111-4111-8111-111111111111';
const ADMIN_B = '22222222-2222-4222-8222-222222222222';
const USER = '33333333-3333-4333-8333-333333333333';
const RETIRED_ADMIN = '44444444-4444-4444-8444-444444444444';

async function setup(db: DbProvider): Promise<void> {
  const { FileMigrationRunner } = await import('@fieldstack/core');
  await new FileMigrationRunner(db, 'core', CORE).run();
  const users: [string, string, boolean, boolean][] = [
    [ADMIN_A, 'a@example.test', true, true],
    [ADMIN_B, 'b@example.test', true, true],
    [USER, 'u@example.test', false, true],
    [RETIRED_ADMIN, 'r@example.test', true, false],
  ];
  for (const [id, email, admin, active] of users) {
    await db.query('INSERT INTO users (id, email, password_hash, is_admin, is_active) VALUES ($1, $2, $3, $4, $5)', [id, email, 'x', admin, active]);
  }
}

function failed(id: string, finishedAt: string, trigger: HistoryEntry['trigger'] = 'scheduled'): HistoryEntry {
  return {
    id,
    type: 'backup',
    trigger,
    status: 'failed',
    startedAt: finishedAt,
    finishedAt,
    file: null,
    sizeBytes: null,
    files: null,
    error: { code: 'BACKUP_STORAGE_UNAVAILABLE', message: 'NAS 저장소에 닿지 않습니다.', hint: 'NAS 연결을 확인하세요.' },
    warnings: [],
    pruned: [],
  };
}

const providers: { name: string; open: () => Promise<{ db: DbProvider; close: () => Promise<void> }> }[] = [
  {
    name: 'SQLite',
    open: async () => {
      const { SqliteProvider } = await import('@fieldstack/core');
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-notify-'));
      const db = new SqliteProvider({ connectionString: path.join(dir, 'test.db') });
      await db.connect();
      return {
        db,
        close: async () => {
          await db.disconnect();
          fs.rmSync(dir, { recursive: true, force: true });
        },
      };
    },
  },
  {
    name: 'PostgreSQL (PGlite)',
    open: async () => {
      const pg = await createTestPg();
      const db = pgliteProvider(pg);
      await db.connect();
      return {
        db,
        close: async () => {
          await db.disconnect();
          await pg.close();
        },
      };
    },
  },
];

describe.each(providers)('알림함 — $name', ({ open }) => {
  let db: DbProvider;
  let close: () => Promise<void>;
  let n: NotificationService;
  let clock = new Date('2026-12-23T00:00:00.000Z');

  beforeAll(async () => {
    ({ db, close } = await open());
    await setup(db);
    n = new NotificationService(db, () => {
      clock = new Date(clock.getTime() + 1000);
      return clock;
    });
    registerCoreEvents(n);
    n.registerEvent({
      id: 'subscription.payment_due',
      audience: 'user',
      source: 'subscription',
      label: { ko: '구독 결제 예정', en: 'x' },
      description: { ko: 'x', en: 'x' },
      defaultEnabled: true,
    });
  }, 60_000);

  afterAll(async () => {
    await close();
  });

  it('이벤트별 켜기/끄기 — 관리자 이벤트는 관리자에게만, 끈 이벤트는 만들지 않음', async () => {
    const userPrefs = await n.prefs(USER);
    expect(userPrefs.map((p) => p.event).sort()).toEqual([IMPORT_RESULT, 'subscription.payment_due']);
    const adminPrefs = await n.prefs(ADMIN_A);
    expect(adminPrefs.map((p) => p.event)).toContain(BACKUP_FAILED);
    expect(adminPrefs.every((p) => p.enabled)).toBe(true);

    // 일반 사용자는 관리자 이벤트를 바꿀 수 없음
    await expect(n.setPrefs(USER, [{ event: BACKUP_FAILED, enabled: false }])).rejects.toThrow(/등록되지 않은/);
    await expect(n.setPrefs(USER, [{ event: 'nope.event', enabled: false }])).rejects.toThrow(/등록되지 않은/);

    const after = await n.setPrefs(USER, [{ event: IMPORT_RESULT, enabled: false }]);
    expect(after.find((p) => p.event === IMPORT_RESULT)?.enabled).toBe(false);
    expect(await n.notifyUser(USER, { event: IMPORT_RESULT, title: '가져오기' })).toBeNull();
    expect(await n.list(USER)).toHaveLength(0);

    // 다시 켜면 만들어짐 (같은 칸을 두 번 저장해도 한 줄)
    await n.setPrefs(USER, [{ event: IMPORT_RESULT, enabled: true }]);
    await n.setPrefs(USER, [{ event: IMPORT_RESULT, enabled: true }]);
    const made = await n.notifyUser(USER, { event: IMPORT_RESULT, title: '가계부 CSV 가져오기 완료 — 3건 추가', level: 'ok', link: '#ledger' });
    expect(made?.link).toBe('#ledger');
    expect(await n.list(USER)).toHaveLength(1);
  });

  it('같은 dedupeKey 는 한 번만, 링크는 앱 안 해시만', async () => {
    const key = 'subscription:abc:2026-12-25';
    const first = await n.notifyUser(USER, { event: 'subscription.payment_due', title: '결제 예정', dedupeKey: key, link: 'https://evil.example/x' });
    const again = await n.notifyUser(USER, { event: 'subscription.payment_due', title: '결제 예정', dedupeKey: key });
    expect(first).not.toBeNull();
    expect(first?.link).toBeNull();
    expect(again).toBeNull();
    const items = await n.list(USER, { audience: 'user' });
    expect(items.filter((i) => i.event === 'subscription.payment_due')).toHaveLength(1);
    await expect(n.notifyUser(USER, { event: BACKUP_FAILED, title: 'x' })).rejects.toThrow(/notifyAdmins/);
  });

  it('관리자 알림은 켜진 관리자마다 한 줄 (꺼진 관리자·일반 사용자 제외), 관리자가 끄면 그 사람만 빠짐', async () => {
    await n.setPrefs(ADMIN_B, [{ event: BACKUP_FAILED, enabled: false }]);
    const made = await notifyBackupHistory(n, failed('backup-1', '2026-12-22T18:30:00.000Z'));
    expect(made).toBe(1);
    const a = await n.list(ADMIN_A, { audience: 'admin' });
    expect(a).toHaveLength(1);
    expect(a[0]!.title).toBe('예약 백업 실패 [BACKUP_STORAGE_UNAVAILABLE]');
    expect(a[0]!.body).toContain('직전 정상 백업은 그대로');
    expect(a[0]!.link).toBe('#admin/backup');
    expect(await n.list(ADMIN_B)).toHaveLength(0);
    expect(await n.list(RETIRED_ADMIN)).toHaveLength(0);
    expect((await n.list(USER, { audience: 'admin' })).length).toBe(0);
    // 같은 기록은 다시 알리지 않음 · 성공 기록은 알리지 않음
    expect(await notifyBackupHistory(n, failed('backup-1', '2026-12-22T18:30:00.000Z'))).toBe(0);
    expect(await notifyBackupHistory(n, { ...failed('backup-2', '2026-12-22T18:31:00.000Z'), status: 'ok', error: null })).toBe(0);
    await n.setPrefs(ADMIN_B, [{ event: BACKUP_FAILED, enabled: true }]);
  });

  it('시작 때 맞추기: 최근 7일 실패만, 이미 알린 것은 다시 안 넣음', async () => {
    const now = new Date('2026-12-23T00:00:00.000Z');
    const history = [
      failed('backup-new', '2026-12-22T19:00:00.000Z', 'manual'),
      failed('backup-1', '2026-12-22T18:30:00.000Z'),
      failed('backup-old', '2026-12-01T03:30:00.000Z'),
    ];
    const made = await syncBackupFailures(n, history, now);
    // backup-new 를 A·B 둘에게, backup-1 은 B 에게만 새로 (A 는 이미 있음), backup-old 는 너무 오래됨
    expect(made).toBe(3);
    expect(await syncBackupFailures(n, history, now)).toBe(0);
    const titles = (await n.list(ADMIN_B)).map((i) => i.title);
    expect(titles).toEqual(['즉시 백업 실패 [BACKUP_STORAGE_UNAVAILABLE]', '예약 백업 실패 [BACKUP_STORAGE_UNAVAILABLE]']);
  });

  it('읽음·안 읽음·지우기는 자기 것만, 안 읽은 수는 개인/관리자 구분', async () => {
    const count = await n.unreadCount(ADMIN_A);
    expect(count).toEqual({ total: 2, admin: 2 });
    const [first] = await n.list(ADMIN_A);
    // 남의 알림은 못 건드림
    expect(await n.markRead(USER, [first!.id])).toBe(0);
    expect(await n.remove(USER, first!.id)).toBe(false);
    expect(await n.markRead(ADMIN_A, [first!.id])).toBe(1);
    expect((await n.unreadCount(ADMIN_A)).total).toBe(1);
    expect((await n.list(ADMIN_A, { unreadOnly: true })).map((i) => i.id)).not.toContain(first!.id);
    expect(await n.markUnread(ADMIN_A, first!.id)).toBe(true);
    expect(await n.markRead(ADMIN_A)).toBe(2);
    expect(await n.clear(ADMIN_A, 'read')).toBe(2);
    expect(await n.list(ADMIN_A)).toHaveLength(0);

    const userCount = await n.unreadCount(USER);
    expect(userCount.admin).toBe(0);
    const [mine] = await n.list(USER);
    expect(await n.remove(USER, mine!.id)).toBe(true);
    expect(await n.clear(USER, 'all')).toBeGreaterThan(0);
    expect(await n.list(USER)).toHaveLength(0);
  });

  it('지운 알림은 목록에서 빠지지만 같은 일(dedupeKey)이 다시 알려지지 않음', async () => {
    const key = 'backup:deleted-one';
    const made = await n.notifyUser(USER, { event: IMPORT_RESULT, title: '지울 알림', dedupeKey: key });
    expect(await n.remove(USER, made!.id)).toBe(true);
    expect(await n.remove(USER, made!.id)).toBe(false);
    expect((await n.list(USER)).map((i) => i.id)).not.toContain(made!.id);
    expect(await n.markUnread(USER, made!.id)).toBe(false);
    expect(await n.notifyUser(USER, { event: IMPORT_RESULT, title: '지울 알림', dedupeKey: key })).toBeNull();
  });

  it(`사용자마다 ${MAX_PER_USER}개까지 — 넘으면 지운 것·읽은 것부터 정리`, async () => {
    const keep = await n.notifyUser(USER, { event: IMPORT_RESULT, title: '안 읽은 첫 알림' });
    const readOne = await n.notifyUser(USER, { event: IMPORT_RESULT, title: '읽은 알림' });
    await n.markRead(USER, [readOne!.id]);
    for (let i = 0; i < MAX_PER_USER - 1; i += 1) {
      await n.notifyUser(USER, { event: IMPORT_RESULT, title: `알림 ${i}` });
    }
    const all = await n.list(USER, { limit: 500 });
    expect(all).toHaveLength(MAX_PER_USER);
    const ids = all.map((i) => i.id);
    expect(ids).toContain(keep!.id);
    expect(ids).not.toContain(readOne!.id);
    await n.removeUser(USER);
    expect(await n.list(USER)).toHaveLength(0);
    expect(await n.prefs(USER)).toEqual(expect.arrayContaining([expect.objectContaining({ event: IMPORT_RESULT, enabled: true })]));
  }, 60_000);

  it('개인 설정: 한 곳에 저장·잘못된 값 무시·예전 값은 한 번만 옮김', async () => {
    const fresh = await readPrefs(db, ADMIN_B);
    expect(fresh).toEqual({ language: 'en', timezone: null, currency: null, theme: null, themeName: null, startupRoute: null, moduleOrder: null, languageSource: null, saved: false });

    const moved = await migrateLocalPrefs(db, ADMIN_B, { theme: 'dark', startupRoute: 'marketplace' });
    expect(moved.migrated.sort()).toEqual(['startupRoute', 'theme']);
    expect(moved.prefs).toMatchObject({ theme: 'dark', startupRoute: 'marketplace', saved: true });

    // 두 번째 옮기기(다른 기기의 다른 값)는 서버 값을 바꾸지 않음
    const again = await migrateLocalPrefs(db, ADMIN_B, { theme: 'light', startupRoute: 'home' });
    expect(again.migrated).toEqual([]);
    expect(again.prefs.theme).toBe('dark');

    const next = await writePrefs(db, ADMIN_B, { language: 'ko', timezone: 'America/New_York', currency: 'USD', theme: null });
    expect(next).toMatchObject({ language: 'ko', timezone: 'America/New_York', currency: 'USD', theme: null, startupRoute: 'marketplace' });

    // 모르는 값(옮기기)은 버림, 저장한 적 없는 사용자는 옮길 것이 없어도 "옮김" 표시
    const junk = await migrateLocalPrefs(db, ADMIN_A, { theme: 'neon', startupRoute: '../etc' });
    expect(junk.migrated).toEqual([]);
    expect(junk.prefs).toMatchObject({ theme: null, startupRoute: null, saved: true });
  });
});
