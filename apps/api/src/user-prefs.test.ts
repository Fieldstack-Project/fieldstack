import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import type { DbProvider } from '@fieldstack/core' with { 'resolution-mode': 'import' };

import { createTestPg, pgliteProvider } from './test-support/pglite-db';
import { applyDetectedLanguage, parseAcceptLanguage, pickLanguage, readPrefs, writePrefs } from './user-prefs';

// 새 사용자의 화면 언어 고르기 (5부 F5 후속): 브라우저 목록 → Accept-Language → 서버 기본값

describe('언어 고르기', () => {
  it('Accept-Language는 q 값 순서, q=0·*는 뺌', () => {
    expect(parseAcceptLanguage('en;q=0.5, ko-KR, fr;q=0.8, de;q=0, *;q=0.1')).toEqual(['ko-KR', 'fr', 'en']);
    expect(parseAcceptLanguage(undefined)).toEqual([]);
    expect(parseAcceptLanguage('')).toEqual([]);
  });

  it('지역이 붙어도 앞부분으로 맞추고, 목록에서 처음 맞는 지원 언어', () => {
    expect(pickLanguage(['ko-KR'], undefined)).toBe('ko');
    expect(pickLanguage(['fr-CA', 'EN_gb', 'ko'], undefined)).toBe('en');
    expect(pickLanguage(['ja'], 'ko-KR,ko;q=0.9')).toBe('ko');
  });

  it('맞는 언어가 없으면 서버 기본값', () => {
    expect(pickLanguage(['ja', 'zh-CN'], 'de')).toBe('en');
    expect(pickLanguage(undefined, undefined)).toBe('en');
    expect(pickLanguage([], undefined, 'ko')).toBe('ko');
  });
});

// ── DB마다 같은 결과: 015 마이그레이션의 예전 계정 표시 · 한 번만 자동으로 맞추기 ──────────
// PostgreSQL(PGlite) · SQLite · 실제 PostgreSQL(TEST_POSTGRES_URL이 있을 때)

const CORE_MIGRATIONS = path.join(__dirname, 'migrations', 'core');
const TEST_POSTGRES_URL = process.env['TEST_POSTGRES_URL'];
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-prefs-'));
const NEW_USER = '0b6f1b9e-1111-4222-8333-000000000001';
const SAVED_PREFS = '0b6f1b9e-1111-4222-8333-000000000002';
const KOREAN = '0b6f1b9e-1111-4222-8333-000000000003';

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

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
      const db = new SqliteProvider({ connectionString: path.join(tmpRoot, `prefs-${Date.now()}-${Math.random().toString(36).slice(2)}.db`) });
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
      const name = `fs_f5_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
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

describe.each(providers)('화면 언어 출처 — $name', ({ skip, open }) => {
  it.skipIf(skip)('015: 설정을 저장했거나 기본값이 아닌 언어를 쓰던 계정만 "본인이 고름"으로 표시', async () => {
    const o = await open();
    try {
      const { FileMigrationRunner } = await import('@fieldstack/core');
      await new FileMigrationRunner(o.db, 'core', CORE_MIGRATIONS).run();
      await o.db.query('INSERT INTO users (id, email, password_hash) VALUES ($1, $2, $3)', [NEW_USER, 'new@example.test', 'x']);
      await o.db.query('INSERT INTO users (id, email, password_hash, prefs_updated_at) VALUES ($1, $2, $3, $4)', [
        SAVED_PREFS,
        'saved@example.test',
        'x',
        new Date().toISOString(),
      ]);
      await o.db.query("INSERT INTO users (id, email, password_hash, language) VALUES ($1, $2, $3, 'ko')", [KOREAN, 'ko@example.test', 'x']);
      // 015의 UPDATE를 마이그레이션 전부터 있던 계정에 다시 적용 (ALTER는 이미 됨)
      const sql = fs.readFileSync(path.join(CORE_MIGRATIONS, '015_language_source.sql'), 'utf8');
      const update = sql.slice(sql.indexOf('UPDATE users'));
      await o.db.query(update);

      expect((await readPrefs(o.db, NEW_USER)).languageSource).toBeNull();
      expect((await readPrefs(o.db, SAVED_PREFS)).languageSource).toBe('user');
      expect((await readPrefs(o.db, KOREAN)).languageSource).toBe('user');

      // 새 계정: 한 번만 자동으로 맞추고, 그 뒤 자동 값은 바꾸지 않음
      const first = await applyDetectedLanguage(o.db, NEW_USER, 'ko');
      expect(first).toMatchObject({ language: 'ko', languageSource: 'auto' });
      const second = await applyDetectedLanguage(o.db, NEW_USER, 'en');
      expect(second).toMatchObject({ language: 'ko', languageSource: 'auto' });

      // 본인이 고른 값은 절대 바꾸지 않음
      const chosen = await writePrefs(o.db, NEW_USER, { language: 'en' });
      expect(chosen).toMatchObject({ language: 'en', languageSource: 'user' });
      expect(await applyDetectedLanguage(o.db, NEW_USER, 'ko')).toMatchObject({ language: 'en', languageSource: 'user' });
      expect(await applyDetectedLanguage(o.db, KOREAN, 'en')).toMatchObject({ language: 'ko', languageSource: 'user' });

      // 언어 말고 다른 설정만 바꾸면 출처는 그대로
      await o.db.query('UPDATE users SET language_source = NULL WHERE id = $1', [SAVED_PREFS]);
      expect((await writePrefs(o.db, SAVED_PREFS, { theme: 'dark' })).languageSource).toBeNull();
    } finally {
      await o.close();
    }
  }, 60_000);
});
