import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Router } from 'express';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { DbProvider } from '@fieldstack/core' with { 'resolution-mode': 'import' };

import { ModuleRegistry } from '../module-registry';
import { createTestPg, pgliteProvider } from '../test-support/pglite-db';
import { ADMIN, createHarness, getJson, login, postComplete, sendJson, type Harness, type Server } from '../test-support/runtime-harness';
import { dropFromModuleOrder, orderModules, PrefsPatch, readPrefs, writePrefs } from '../user-prefs';

// ── 모듈 순서 — 사람마다 저장, 새 모듈은 맨 아래, 없는 모듈은 무시 ─────────

const CORE_MIGRATIONS = path.join(__dirname, '..', 'migrations', 'core');
const TEST_POSTGRES_URL = process.env['TEST_POSTGRES_URL'];
const ME = '0b6f1b9e-1111-4222-8333-444455556666';
const OTHER = '0b6f1b9e-9999-4222-8333-444455556666';
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-module-order-'));
const names = (list: { name: string }[]) => list.map((m) => m.name);
const mods = (...list: string[]) => list.map((name) => ({ name }));

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('순서 적용', () => {
  it('정하지 않으면 기본 순서, 새 모듈은 맨 아래, 없는 모듈은 빠짐', () => {
    const all = mods('ledger', 'media', 'subscription');
    expect(names(orderModules(all, null))).toEqual(['ledger', 'media', 'subscription']);
    expect(names(orderModules(all, ['subscription', 'ledger', 'media']))).toEqual(['subscription', 'ledger', 'media']);
    // 순서에 없는 모듈이 여럿이면 자기들끼리는 기본 순서
    expect(names(orderModules(all, ['subscription']))).toEqual(['subscription', 'ledger', 'media']);
    expect(names(orderModules(all, ['gone', 'media', 'ledger', 'subscription']))).toEqual(['media', 'ledger', 'subscription']);
    expect(names(orderModules(all, []))).toEqual(['ledger', 'media', 'subscription']);
  });

  it('겹치거나 이상한 이름은 받지 않음', () => {
    expect(PrefsPatch.safeParse({ moduleOrder: ['media', 'ledger'] }).success).toBe(true);
    expect(PrefsPatch.safeParse({ moduleOrder: null }).success).toBe(true);
    for (const bad of [['media', 'media'], ['../etc'], [''], [1], 'media', Array.from({ length: 201 }, (_, i) => `m${i}`)]) {
      expect(PrefsPatch.safeParse({ moduleOrder: bad }).success).toBe(false);
    }
  });
});

type Opened = { db: DbProvider; close(): Promise<void> };
const providers: { name: string; skip?: boolean; open(): Promise<Opened> }[] = [
  {
    name: 'SQLite',
    open: async () => {
      const { SqliteProvider } = await import('@fieldstack/core');
      const db = new SqliteProvider({ connectionString: path.join(tmpRoot, 'order.db') });
      await db.connect();
      return { db, close: () => db.disconnect() };
    },
  },
  {
    name: 'PostgreSQL (PGlite)',
    open: async () => {
      const pg = await createTestPg();
      const db = pgliteProvider(pg);
      await db.connect();
      return { db, close: () => pg.close() };
    },
  },
  {
    name: 'PostgreSQL (실제 서버, TEST_POSTGRES_URL)',
    skip: !TEST_POSTGRES_URL,
    open: async () => {
      const { PostgresProvider } = await import('@fieldstack/core');
      const admin = new PostgresProvider({ connectionString: TEST_POSTGRES_URL ?? '' });
      await admin.connect();
      const name = `fs_order_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      await admin.query(`CREATE DATABASE ${name}`);
      const url = new URL(TEST_POSTGRES_URL ?? '');
      url.pathname = `/${name}`;
      const db = new PostgresProvider({ connectionString: url.toString() });
      await db.connect();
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

describe('저장·불러오기', () => {
  for (const p of providers) {
    it.skipIf(p.skip)(p.name, async () => {
      const { FileMigrationRunner } = await import('@fieldstack/core');
      const { db, close } = await p.open();
      try {
        await new FileMigrationRunner(db, 'core', CORE_MIGRATIONS).run();
        for (const [id, email] of [[ME, 'me@example.test'], [OTHER, 'other@example.test']]) {
          await db.query('INSERT INTO users (id, email, password_hash) VALUES ($1, $2, $3)', [id, email, 'x']);
        }
        expect((await readPrefs(db, ME)).moduleOrder).toBeNull();

        await writePrefs(db, ME, { moduleOrder: ['media', 'subscription', 'ledger'] });
        expect((await readPrefs(db, ME)).moduleOrder).toEqual(['media', 'subscription', 'ledger']);
        // 다른 설정을 저장해도 순서는 그대로, 다른 사람 것도 그대로
        await writePrefs(db, ME, { theme: 'dark' });
        expect(await readPrefs(db, ME)).toMatchObject({ theme: 'dark', moduleOrder: ['media', 'subscription', 'ledger'] });
        expect((await readPrefs(db, OTHER)).moduleOrder).toBeNull();

        // 끈 모듈은 순서에서 빠짐. 정하지 않은 사람은 정하지 않은 채로
        await dropFromModuleOrder(db, ME, 'media');
        await dropFromModuleOrder(db, OTHER, 'media');
        expect((await readPrefs(db, ME)).moduleOrder).toEqual(['subscription', 'ledger']);
        expect(await readPrefs(db, OTHER)).toMatchObject({ moduleOrder: null, saved: false });

        // 기본 순서로 되돌리기, 못 읽는 값은 정하지 않은 것으로
        expect((await writePrefs(db, ME, { moduleOrder: null })).moduleOrder).toBeNull();
        await db.query('UPDATE users SET module_order = $1 WHERE id = $2', ['{broken', ME]);
        expect((await readPrefs(db, ME)).moduleOrder).toBeNull();
      } finally {
        await close();
      }
    });
  }
});

describe('API — 사이드바·홈이 받는 목록', () => {
  const USER = { email: 'member@example.test', password: 'Fake-Password-9' };
  const registry = ModuleRegistry.getInstance();
  let h: Harness;
  let s: Server;
  let mine: string;
  let admin: string;
  let restoreConsole: () => void;

  const add = (name: string) =>
    registry.register({
      name,
      basePath: `/api/test-${name}`,
      manifest: { name, version: '1.0.0', displayName: name, description: '', enabled: true, dependencies: [] } as never,
      router: Router(),
    });
  /** 시험용으로 등록한 모듈만 */
  const list = async (token: string) => {
    const r = await getJson(s.url, '/core/modules/me', token);
    expect(r.status).toBe(200);
    return (r.body.data as unknown as { modules: { name: string; enabled: boolean }[] }).modules.filter((m) => m.name.startsWith('t-'));
  };
  const save = (token: string, moduleOrder: unknown) => sendJson(s.url, 'PATCH', '/core/users/me/settings', { moduleOrder }, { token });
  const toggle = (token: string, name: string) => sendJson(s.url, 'PATCH', `/core/modules/${name}/toggle`, {}, { token });

  beforeEach(async () => {
    const spies = (['log', 'info', 'warn', 'error'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
    restoreConsole = () => spies.forEach((sp) => sp.mockRestore());
    h = await createHarness();
    s = await h.start();
    await postComplete(s.url);
    await s.runtime.appServices!.userAuth.createUser(USER.email, USER.password, false, false);
    mine = (await login(s.url, USER.email, USER.password))!;
    admin = (await login(s.url, ADMIN.email, ADMIN.password))!;
    ['t-a', 't-b', 't-c'].forEach(add);
  });

  afterEach(async () => {
    ['t-a', 't-b', 't-c', 't-new'].forEach((n) => registry.unregister(`/api/test-${n}`));
    await h.cleanup();
    restoreConsole();
  });

  it('저장한 순서로 오고 다른 사람은 기본 순서, 새 모듈은 맨 아래, 없어진 모듈은 빠짐', async () => {
    expect(names(await list(mine))).toEqual(['t-a', 't-b', 't-c']);
    const saved = await save(mine, ['t-c', 't-a', 't-b']);
    expect(saved.status).toBe(200);
    expect(saved.body.data).toMatchObject({ moduleOrder: ['t-c', 't-a', 't-b'] });
    expect(names(await list(mine))).toEqual(['t-c', 't-a', 't-b']);
    expect(names(await list(admin))).toEqual(['t-a', 't-b', 't-c']);

    add('t-new');
    expect(names(await list(mine))).toEqual(['t-c', 't-a', 't-b', 't-new']);
    registry.unregister('/api/test-t-a');
    expect(names(await list(mine))).toEqual(['t-c', 't-b', 't-new']);

    expect((await save(mine, ['t-c', 't-c'])).status).toBe(400);
    expect(names(await list(mine))).toEqual(['t-c', 't-b', 't-new']);
  });

  it('껐다가 다시 켠 모듈은 맨 아래', async () => {
    await save(mine, ['t-c', 't-a', 't-b']);
    expect((await toggle(mine, 't-c')).body.data).toMatchObject({ enabled: false });
    expect(names((await list(mine)).filter((m) => m.enabled))).toEqual(['t-a', 't-b']);
    expect((await toggle(mine, 't-c')).body.data).toMatchObject({ enabled: true });
    expect(names((await list(mine)).filter((m) => m.enabled))).toEqual(['t-a', 't-b', 't-c']);
  });
});
