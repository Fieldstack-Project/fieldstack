import pg from 'pg';

import type { DbConnectionConfig, DbProvider, DbRow } from '../index.js';
import { coreLog } from '../../logging.js';

const { Pool } = pg;

// core 패키지에서는 coreLog를 통해 로그 포맷을 일괄 적용한다.
function dbLog(msg: string): void {
  coreLog.info('db', msg);
}
function dbError(msg: string): void {
  coreLog.error('db', msg);
}

const MAX_RETRIES = 5;
const RETRY_DELAY_MS = 2000;

// 다시 시도해도 결과가 같은 오류 — 기다리지 않고 바로 실패한다.
// 28P01·28000: 인증 실패, 3D000: 데이터베이스 없음, 42501: 권한 없음
const NON_RETRYABLE_CODES = new Set(['28P01', '28000', '3D000', '42501']);

/**
 * PostgreSQL 연결 실패. 원래 오류의 code(예: 28P01, ECONNREFUSED)를 그대로 담아
 * 호출자가 "DB가 꺼짐"과 "비밀번호 틀림"을 구분할 수 있게 한다.
 */
export class DbConnectionError extends Error {
  public readonly code: string | undefined;

  public constructor(message: string, cause: unknown) {
    super(message, { cause });
    this.name = 'DbConnectionError';
    const code = (cause as { code?: unknown } | null)?.code;
    this.code = typeof code === 'string' ? code : undefined;
  }
}

export class PostgresProvider implements DbProvider {
  public readonly name = 'postgres';
  private pool: pg.Pool | null = null;

  public constructor(private readonly config: DbConnectionConfig) {}

  public async connect(): Promise<void> {
    this.pool = new Pool({ connectionString: this.config.connectionString });
    // 쉬고 있는 연결이 끊기면(DB 재시작 등) pool이 'error'를 낸다. 듣는 곳이 없으면 프로세스가 죽으므로 기록만 한다.
    this.pool.on('error', (err) => {
      dbError(`PostgreSQL idle connection error: ${err.message}`);
    });

    // 지수 백오프 재시도 — attempt 1: 2s, 2: 4s, 3: 6s, 4: 8s, 5: 실패 (최대 20s 대기)
    // Docker 컨테이너 초기화처럼 DB가 늦게 올라오는 환경을 위한 여유 시간 확보
    for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
      try {
        const client = await this.pool.connect();
        client.release();
        dbLog(`PostgreSQL connected`);
        return;
      } catch (err) {
        const code = (err as { code?: unknown }).code;
        const retryable = !(typeof code === 'string' && NON_RETRYABLE_CODES.has(code));
        const isLast = attempt === MAX_RETRIES || !retryable;
        dbError(`PostgreSQL connection failed (attempt ${attempt}/${MAX_RETRIES}): ${(err as Error).message}`);
        if (isLast) {
          await this.pool.end().catch(() => undefined);
          this.pool = null;
          // 에러 메시지는 간결하게 유지하고, [db] 태그/타임스탬프는 상위 로거가 담당한다.
          throw new DbConnectionError(
            retryable
              ? 'Could not connect to PostgreSQL after max retries'
              : `Could not connect to PostgreSQL: ${(err as Error).message}`,
            err,
          );
        }
        await sleep(RETRY_DELAY_MS * attempt);
      }
    }
  }

  public async disconnect(): Promise<void> {
    await this.pool?.end();
    this.pool = null;
    dbLog(`PostgreSQL disconnected`);
  }

  public async query<T extends DbRow = DbRow>(sql: string, params?: unknown[]): Promise<T[]> {
    if (!this.pool) throw new Error('PostgreSQL: not connected');
    const result = await this.pool.query<T>(sql, params);
    return result.rows;
  }

  public async transaction<T>(fn: (tx: DbProvider) => Promise<T>): Promise<T> {
    if (!this.pool) throw new Error('PostgreSQL: not connected');
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      // 트랜잭션 클라이언트를 DbProvider 인터페이스로 래핑.
      // connect/disconnect는 no-op — 트랜잭션 내부에서는 커넥션 관리 불필요.
      // 중첩 transaction() 호출은 동일 클라이언트로 위임하지만 savepoint는 미지원.
      const tx: DbProvider = {
        name: this.name,
        connect: async () => undefined,
        disconnect: async () => undefined,
        query: async <R extends DbRow = DbRow>(s: string, p?: unknown[]) => {
          const r = await client.query<R>(s, p);
          return r.rows;
        },
        transaction: (innerFn) => innerFn(tx),
      };
      const result = await fn(tx);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
