import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import type BetterSqlite3 from 'better-sqlite3';

import type { DbConnectionConfig, DbProvider, DbRow } from '../index.js';
import { coreLog } from '../../logging.js';

/**
 * SQLite Provider — 혼자 쓰는 간편 설치(SQLite형 Docker 등)용
 *
 * - better-sqlite3 기반 (동기 API를 DbProvider async 인터페이스로 래핑)
 * - PostgreSQL 호환 함수 등록: gen_random_uuid(), now()
 * - $1/$2 파라미터 → ? 변환. 같은 번호를 두 번 쓰거나 순서가 섞여도 값을 맞춰 넣는다.
 * - 값 변환: true/false → 1/0, Date → ISO 문자열, undefined → null
 *   (better-sqlite3는 boolean을 받지 못한다)
 * - 읽을 때: 선언 형식이 BOOLEAN인 열은 true/false로 돌려준다 (PostgreSQL과 같게)
 * - RETURNING 절 지원 (SQLite 3.35.0+)
 * - 트랜잭션은 한 번에 하나씩. 트랜잭션 도중 다른 요청의 쿼리는 끝날 때까지 기다린다
 *   (await 사이에 다른 요청의 쿼리가 끼어들어 같은 트랜잭션에 섞이지 않게).
 * - 데이터 디렉터리 자동 생성
 *
 * PostgreSQL에서 SQLite로, 또는 그 반대로 데이터를 옮기는 기능은 없다.
 */
export class SqliteProvider implements DbProvider {
  public readonly name = 'sqlite';

  // import type으로 선언, 런타임에 동적 import로 로드
  private db: BetterSqlite3.Database | null = null;

  /** 진행 중인 트랜잭션이 끝나면 풀리는 약속 (없으면 null) */
  private activeTx: Promise<void> | null = null;
  /** 트랜잭션 차례 (앞 트랜잭션이 끝나야 다음이 시작) */
  private txQueue: Promise<void> = Promise.resolve();
  private savepointSeq = 0;

  public constructor(private readonly config: DbConnectionConfig) {}

  public async connect(): Promise<void> {
    // 동적 import — better-sqlite3 가 설치되지 않으면 이 시점에 오류 발생
    const { default: Database } = await import('better-sqlite3');

    if (this.config.connectionString !== ':memory:') {
      // 데이터 디렉터리 자동 생성
      const dbDir = path.dirname(path.resolve(this.config.connectionString));
      fs.mkdirSync(dbDir, { recursive: true });
    }

    this.db = new Database(this.config.connectionString);

    // 성능 최적화 + 외래 키 제약 활성화
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    // 다른 프로세스가 잠깐 쓰는 중이면 바로 실패하지 않고 기다린다
    this.db.pragma('busy_timeout = 5000');

    // ── PostgreSQL 호환 함수 등록 ─────────────────────────────
    // migration SQL / 서비스 코드가 PostgreSQL 함수를 그대로 쓸 수 있도록 한다
    this.db.function('gen_random_uuid', () => crypto.randomUUID());
    // 마이그레이션의 {{NOW}} 기본값과 같은 형식(ISO 8601, UTC, 밀리초)
    this.db.function('now', () => new Date().toISOString());

    coreLog.info('db', `SQLite connected: ${this.config.connectionString}`);
  }

  public async disconnect(): Promise<void> {
    this.db?.close();
    this.db = null;
    coreLog.info('db', 'SQLite disconnected');
  }

  public async query<T extends DbRow = DbRow>(sql: string, params?: unknown[]): Promise<T[]> {
    // 다른 요청의 트랜잭션이 진행 중이면 끝날 때까지 기다린다
    while (this.activeTx) await this.activeTx;
    return this.run<T>(sql, params);
  }

  public async transaction<T>(fn: (tx: DbProvider) => Promise<T>): Promise<T> {
    if (!this.db) throw new Error('SQLite: not connected');

    // 차례 기다리기
    let release!: () => void;
    const done = new Promise<void>((resolve) => {
      release = resolve;
    });
    const previous = this.txQueue;
    this.txQueue = previous.then(() => done);
    await previous;

    this.activeTx = done;
    const tx = this.txHandle();
    try {
      this.connected().exec('BEGIN IMMEDIATE');
      try {
        const result = await fn(tx);
        this.connected().exec('COMMIT');
        return result;
      } catch (err) {
        try {
          this.connected().exec('ROLLBACK');
        } catch {
          // ROLLBACK 실패는 무시 (이미 오류 상태이므로)
        }
        throw err;
      }
    } finally {
      this.activeTx = null;
      release();
    }
  }

  // ── 내부 ─────────────────────────────────────────────────────

  private connected(): BetterSqlite3.Database {
    if (!this.db) throw new Error('SQLite: not connected');
    return this.db;
  }

  /** 트랜잭션 안에서 쓰는 핸들: 기다리지 않고 바로 실행, 안쪽 트랜잭션은 SAVEPOINT */
  private txHandle(): DbProvider {
    const handle: DbProvider = {
      name: this.name,
      connect: async () => undefined,
      disconnect: async () => undefined,
      query: async <R extends DbRow = DbRow>(sql: string, params?: unknown[]) => this.run<R>(sql, params),
      transaction: async <R>(inner: (tx: DbProvider) => Promise<R>): Promise<R> => {
        const name = `sp_${++this.savepointSeq}`;
        this.connected().exec(`SAVEPOINT ${name}`);
        try {
          const result = await inner(handle);
          this.connected().exec(`RELEASE ${name}`);
          return result;
        } catch (err) {
          this.connected().exec(`ROLLBACK TO ${name}`);
          this.connected().exec(`RELEASE ${name}`);
          throw err;
        }
      },
    };
    return handle;
  }

  private run<T extends DbRow>(sql: string, params?: unknown[]): T[] {
    const db = this.connected();
    const hasParams = Boolean(params && params.length > 0);
    const { text, values } = hasParams ? bindParams(sql, params ?? []) : { text: sql, values: [] };
    const trimmed = text.trimStart();

    // 결과 행을 반환하는 구문 판별.
    // SELECT/WITH로 시작하거나 RETURNING 절을 포함하면 all()로 결과 행을 가져온다.
    // INSERT/UPDATE/DELETE without RETURNING, DDL(CREATE/ALTER/DROP) 등은 run()/exec()로 처리.
    const returnsRows = /^(SELECT|WITH)\b/i.test(trimmed) || /\bRETURNING\b/i.test(text);

    if (!hasParams && !returnsRows) {
      // 파라미터 없음 → exec() 사용 (마이그레이션 등 멀티 구문 지원)
      db.exec(trimmed);
      return [];
    }

    const stmt = db.prepare(trimmed);
    if (!returnsRows) {
      stmt.run(...values);
      return [];
    }
    const rows = stmt.all(...values) as DbRow[];
    return convertBooleanColumns(stmt, rows) as T[];
  }
}

// ── 값 변환 ──────────────────────────────────────────────────

/** better-sqlite3가 받을 수 있는 값으로 바꾼다 */
export function toSqliteValue(value: unknown): unknown {
  if (value === undefined) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (value instanceof Date) return value.toISOString();
  if (value !== null && typeof value === 'object' && !Buffer.isBuffer(value) && !(value instanceof Uint8Array)) {
    // PostgreSQL 드라이버처럼 객체·배열은 JSON 문자열로
    return JSON.stringify(value);
  }
  return value;
}

/**
 * $1, $2 … → ? 로 바꾸고, 나온 순서대로 값을 늘어놓는다.
 * 같은 번호가 두 번 나오거나($1 … $1) 순서가 섞여도($2 … $1) 맞는 값이 들어간다.
 */
export function bindParams(sql: string, params: unknown[]): { text: string; values: unknown[] } {
  const values: unknown[] = [];
  const text = sql.replace(/\$(\d+)/g, (_match, n: string) => {
    const index = Number(n) - 1;
    if (index < 0 || index >= params.length) {
      throw new Error(`SQLite: 파라미터 $${n}에 해당하는 값이 없습니다 (값 ${params.length}개)`);
    }
    values.push(toSqliteValue(params[index]));
    return '?';
  });
  return { text, values };
}

/** 선언 형식이 BOOLEAN인 열(0/1)을 true/false로 바꾼다 */
function convertBooleanColumns(stmt: BetterSqlite3.Statement, rows: DbRow[]): DbRow[] {
  if (rows.length === 0) return rows;
  let boolColumns: string[];
  try {
    boolColumns = stmt
      .columns()
      .filter((c) => (c.type ?? '').toUpperCase() === 'BOOLEAN')
      .map((c) => c.name);
  } catch {
    return rows;
  }
  if (boolColumns.length === 0) return rows;
  for (const row of rows) {
    for (const name of boolColumns) {
      const v = row[name];
      if (v === 0 || v === 1) row[name] = v === 1;
    }
  }
  return rows;
}
