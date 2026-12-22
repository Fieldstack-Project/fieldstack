import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { applyDialect, rewriteAddColumnIfNotExists } from '../migrations/index';
import { bindParams, SqliteProvider, toSqliteValue } from './sqlite';

let db: SqliteProvider;

beforeEach(async () => {
  db = new SqliteProvider({ connectionString: ':memory:' });
  await db.connect();
});

afterEach(async () => {
  await db.disconnect();
});

describe('SQLite 값 넘기기', () => {
  it('true/false·Date·undefined를 SQLite가 받는 값으로 바꾼다', () => {
    expect(toSqliteValue(true)).toBe(1);
    expect(toSqliteValue(false)).toBe(0);
    expect(toSqliteValue(undefined)).toBeNull();
    expect(toSqliteValue(new Date('2026-01-02T03:04:05.006Z'))).toBe('2026-01-02T03:04:05.006Z');
    expect(toSqliteValue({ a: 1 })).toBe('{"a":1}');
    expect(toSqliteValue('x')).toBe('x');
  });

  it('같은 번호를 두 번 쓰거나 순서가 섞여도 맞는 값을 넣는다', () => {
    expect(bindParams('SELECT $2 AS b, $1 AS a, $2 AS c', ['A', 'B'])).toEqual({
      text: 'SELECT ? AS b, ? AS a, ? AS c',
      values: ['B', 'A', 'B'],
    });
    expect(() => bindParams('SELECT $3', ['a'])).toThrow();
  });

  it('boolean 파라미터로 넣고 BOOLEAN 열은 true/false로 읽는다', async () => {
    await db.query('CREATE TABLE t (id INTEGER PRIMARY KEY, flag BOOLEAN NOT NULL, n INTEGER)');
    await db.query('INSERT INTO t (id, flag, n) VALUES ($1, $2, $3)', [1, true, 1]);
    await db.query('INSERT INTO t (id, flag, n) VALUES ($1, $2, $3)', [2, false, 0]);
    const rows = await db.query<{ id: number; flag: unknown; n: unknown }>(
      'SELECT id, flag, n FROM t WHERE flag = $1 OR id = $2 ORDER BY id',
      [true, 2],
    );
    expect(rows).toEqual([
      { id: 1, flag: true, n: 1 },
      { id: 2, flag: false, n: 0 },
    ]);
    const returning = await db.query<{ flag: unknown }>('UPDATE t SET flag = $1 WHERE id = $2 RETURNING flag', [true, 2]);
    expect(returning).toEqual([{ flag: true }]);
  });
});

describe('SQLite 트랜잭션', () => {
  beforeEach(async () => {
    await db.query('CREATE TABLE c (k TEXT PRIMARY KEY, v INTEGER NOT NULL)');
    await db.query("INSERT INTO c (k, v) VALUES ('x', 0)");
  });

  it('실패하면 되돌린다', async () => {
    await expect(
      db.transaction(async (tx) => {
        await tx.query("UPDATE c SET v = 5 WHERE k = 'x'");
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(await db.query('SELECT v FROM c')).toEqual([{ v: 0 }]);
  });

  it('동시에 들어온 트랜잭션이 섞이지 않고 차례로 돈다', async () => {
    const bump = () =>
      db.transaction(async (tx) => {
        const [row] = await tx.query<{ v: number }>("SELECT v FROM c WHERE k = 'x'");
        await new Promise((r) => setTimeout(r, 5));
        await tx.query("UPDATE c SET v = $1 WHERE k = 'x'", [(row?.v ?? 0) + 1]);
      });
    await Promise.all([bump(), bump(), bump(), bump()]);
    expect(await db.query('SELECT v FROM c')).toEqual([{ v: 4 }]);
  });

  it('트랜잭션 도중 다른 요청의 쿼리는 끝난 뒤에 실행된다 (되돌린 값이 보이지 않음)', async () => {
    let seen: unknown;
    const tx = db.transaction(async (t) => {
      await t.query("UPDATE c SET v = 9 WHERE k = 'x'");
      const outside = db.query("SELECT v FROM c WHERE k = 'x'").then((r) => {
        seen = r[0];
      });
      await new Promise((r) => setTimeout(r, 10));
      expect(seen).toBeUndefined();
      void outside;
      throw new Error('rollback');
    });
    await expect(tx).rejects.toThrow('rollback');
    await new Promise((r) => setTimeout(r, 0));
    expect(seen).toEqual({ v: 0 });
  });

  it('안쪽 트랜잭션은 SAVEPOINT로 처리한다', async () => {
    await db.transaction(async (tx) => {
      await tx.query("UPDATE c SET v = 1 WHERE k = 'x'");
      await expect(
        tx.transaction(async (inner) => {
          await inner.query("UPDATE c SET v = 2 WHERE k = 'x'");
          throw new Error('inner');
        }),
      ).rejects.toThrow('inner');
    });
    expect(await db.query('SELECT v FROM c')).toEqual([{ v: 1 }]);
  });
});

describe('SQLite 마이그레이션 방언', () => {
  it('{{NOW}} 기본값이 SQLite에서 문법 오류 없이 ISO 시각으로 들어간다', async () => {
    const sql = applyDialect(
      'CREATE TABLE n (id {{UUID_PRIMARY_KEY}}, ok BOOLEAN NOT NULL DEFAULT {{BOOLEAN_TRUE}}, at TIMESTAMPTZ NOT NULL DEFAULT {{NOW}}, at2 TEXT DEFAULT ({{NOW}}));',
      'sqlite',
    );
    await db.query(sql);
    await db.query('INSERT INTO n DEFAULT VALUES');
    const [row] = await db.query<{ id: string; ok: unknown; at: string; at2: string }>('SELECT * FROM n');
    expect(row?.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(row?.ok).toBe(true);
    expect(row?.at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(row?.at2).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('ADD COLUMN IF NOT EXISTS: 없으면 추가, 있으면 건너뜀', async () => {
    await db.query('CREATE TABLE u (id INTEGER PRIMARY KEY, name TEXT)');
    const sql = `-- 설명
ALTER TABLE u ADD COLUMN IF NOT EXISTS name TEXT;
ALTER TABLE u
  ADD COLUMN IF NOT EXISTS language TEXT NOT NULL DEFAULT 'en';
CREATE INDEX IF NOT EXISTS u_lang ON u (language);`;
    const rewritten = await rewriteAddColumnIfNotExists(db, sql);
    expect(rewritten).not.toMatch(/IF NOT EXISTS name/);
    await db.query(rewritten);
    const cols = await db.query<{ name: string }>('SELECT name FROM pragma_table_info($1)', ['u']);
    expect(cols.map((c) => c.name)).toEqual(['id', 'name', 'language']);
    // 다시 돌려도 문제 없음
    await db.query(await rewriteAddColumnIfNotExists(db, sql));
  });
});

describe('SQLite 기본값 함수 괄호', () => {
  it('토큰 없이 쓴 DEFAULT gen_random_uuid()도 SQLite에서 된다', async () => {
    const sql = applyDialect('CREATE TABLE g (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), t TEXT DEFAULT now());', 'sqlite');
    expect(sql).toContain('DEFAULT (gen_random_uuid())');
    expect(applyDialect('DEFAULT gen_random_uuid()', 'postgres')).toBe('DEFAULT gen_random_uuid()');
    await db.query(sql);
    await db.query('INSERT INTO g DEFAULT VALUES');
    const [row] = await db.query<{ id: string; t: string }>('SELECT * FROM g');
    expect(row?.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(row?.t).toMatch(/Z$/);
  });
});
