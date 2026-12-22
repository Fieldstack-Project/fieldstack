import { PGlite, type Transaction } from '@electric-sql/pglite';

import type { DbProvider, DbRow } from '@fieldstack/core' with { 'resolution-mode': 'import' };

// ── 테스트용 PostgreSQL (PGlite, 메모리 안에서 도는 진짜 PostgreSQL) ──
//
// Docker·외부 DB 없이 설치 흐름을 실제 SQL(트랜잭션·잠금 포함)로 시험하려고 쓴다.
// 운영 코드에서는 쓰지 않는다.

type Queryable = Pick<PGlite, 'query' | 'exec'> | Transaction;

function wrap(target: Queryable): DbProvider['query'] {
  return async <T extends DbRow = DbRow>(sql: string, params?: unknown[]): Promise<T[]> => {
    if (params && params.length > 0) {
      const r = await target.query<T>(sql, params);
      return r.rows;
    }
    // 파라미터가 없으면 exec — 마이그레이션처럼 여러 문장을 한 번에 실행
    const results = await target.exec(sql);
    const last = results[results.length - 1];
    return (last?.rows ?? []) as T[];
  };
}

export interface TestDb extends DbProvider {
  /** 연결 끊기·다시 붙기를 흉내 낼 때 쓰는 원래 PGlite */
  readonly pg: PGlite;
}

/** 같은 PGlite를 여러 번 "연결"할 수 있게 한다 (disconnect해도 데이터는 남음). */
export function pgliteProvider(pg: PGlite): TestDb {
  let connected = false;
  const provider: TestDb = {
    name: 'postgres',
    pg,
    connect: async () => {
      connected = true;
    },
    disconnect: async () => {
      connected = false;
    },
    query: async (sql, params) => {
      if (!connected) throw new Error('PostgreSQL: not connected');
      return wrap(pg)(sql, params);
    },
    transaction: async (fn) => {
      if (!connected) throw new Error('PostgreSQL: not connected');
      return pg.transaction(async (tx) => {
        const txProvider: DbProvider = {
          name: 'postgres',
          connect: async () => undefined,
          disconnect: async () => undefined,
          query: wrap(tx),
          transaction: (inner) => inner(txProvider),
        };
        return fn(txProvider);
      });
    },
  };
  return provider;
}

export async function createTestPg(): Promise<PGlite> {
  const pg = new PGlite();
  await pg.waitReady;
  return pg;
}
