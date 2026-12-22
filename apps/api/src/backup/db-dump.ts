import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import type { DbProvider } from '@fieldstack/core' with { 'resolution-mode': 'import' };

// ── DB 백업·복원 (앱이 직접 읽고 쓰는 형식) ─────────────────────────
//
// SQLite:     실행 중에도 일관된 사본을 VACUUM INTO로 만든다 (한 문장 = 한 읽기 트랜잭션의 스냅숏).
//             복원은 그 파일을 검사(integrity_check·표별 행 수)한 뒤 이름 바꾸기로 한 번에 바꾼다.
// PostgreSQL: pg_dump 실행 파일에 기대지 않는다 (이미지·리눅스 배포본에 없고, 서버 주 버전과 맞아야 함).
//             한 REPEATABLE READ 읽기 전용 트랜잭션 안에서 표마다 모든 열을 PostgreSQL 글자 표현(::text)으로 읽는다
//             — 날짜·금액(DECIMAL)·시각(시간대 포함)·불리언·JSON이 글자 그대로라 값이 바뀌지 않는다.
//             복원은 한 트랜잭션: 표를 지우고 → 백업에 적힌 마이그레이션을 그 순서대로 다시 실행해 같은 표를 만들고 →
//             행을 넣고 → 일련번호를 맞추고 → 행 수를 확인하고 → (이 프로그램이 더 새 버전이면) 남은 마이그레이션까지 실행한 뒤
//             COMMIT. 중간에 실패하면 ROLLBACK이라 원래 데이터가 그대로 남는다.

const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;
const MODULE_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const MIGRATION_FILE_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,120}\.sql$/;

export function quoteIdent(name: string): string {
  if (!IDENT_RE.test(name)) throw new Error(`표·열 이름이 올바르지 않습니다: ${JSON.stringify(name.slice(0, 80))}`);
  return `"${name}"`;
}

function num(v: unknown): number {
  const n = typeof v === 'bigint' ? Number(v) : Number(v);
  return Number.isFinite(n) ? n : 0;
}

// ── 마이그레이션 파일 찾기 ─────────────────────────────────────

export interface MigrationDirs {
  coreDir: string;
  modulesDir: string;
}

export function migrationFilePath(module: string, filename: string, dirs: MigrationDirs): string | null {
  if (!MIGRATION_FILE_RE.test(filename)) return null;
  if (module === 'core') return path.join(dirs.coreDir, filename);
  if (!MODULE_RE.test(module)) return null;
  return path.join(dirs.modulesDir, module, 'backend', 'migrations', filename);
}

export function fileSha256(file: string): string | null {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  } catch {
    return null;
  }
}

export interface AppliedMigration {
  id: number;
  module: string;
  filename: string;
}

export async function appliedMigrations(db: DbProvider): Promise<AppliedMigration[]> {
  try {
    const rows = await db.query<{ id: unknown; module: string; filename: string }>('SELECT id, module, filename FROM _migrations ORDER BY id');
    return rows.map((r) => ({ id: num(r.id), module: r.module, filename: r.filename }));
  } catch {
    return [];
  }
}

// ── 표 목록·행 수 ─────────────────────────────────────────────

export async function listTables(db: DbProvider): Promise<string[]> {
  if (db.name === 'sqlite') {
    const rows = await db.query<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    );
    return rows.map((r) => r.name);
  }
  const rows = await db.query<{ table_name: string }>(
    `SELECT table_name FROM information_schema.tables
     WHERE table_schema = current_schema() AND table_type = 'BASE TABLE' ORDER BY table_name`,
  );
  return rows.map((r) => r.table_name);
}

export async function countRows(db: DbProvider, tables: string[]): Promise<{ name: string; rows: number }[]> {
  const out: { name: string; rows: number }[] = [];
  for (const t of tables) {
    if (!IDENT_RE.test(t)) continue;
    const r = await db.query<{ n: unknown }>(`SELECT COUNT(*) AS n FROM ${quoteIdent(t)}`);
    out.push({ name: t, rows: num(r[0]?.n) });
  }
  return out;
}

// ── SQLite ────────────────────────────────────────────────────

/** 실행 중인 DB의 일관된 사본을 target에 만든다 (target이 있으면 실패) */
export async function snapshotSqlite(db: DbProvider, target: string): Promise<void> {
  if (db.name !== 'sqlite') throw new Error('SQLite DB가 아닙니다');
  await db.query('VACUUM INTO $1', [target]);
}

export async function sqliteIntegrity(db: DbProvider): Promise<string> {
  // PRAGMA 문은 provider가 결과 없이 실행할 수 있어 표 함수로 읽는다
  const rows = await db.query<{ result: string }>('SELECT integrity_check AS result FROM pragma_integrity_check()');
  if (rows.length === 0) return '결과 없음';
  return rows.map((r) => String(r.result ?? '')).join('; ');
}

// ── PostgreSQL ────────────────────────────────────────────────

export interface PgTableDump {
  name: string;
  columns: string[];
  rows: (string | null)[][];
}

async function pgColumns(db: DbProvider, table: string): Promise<{ name: string; default: string | null }[]> {
  const rows = await db.query<{ column_name: string; column_default: string | null }>(
    `SELECT column_name, column_default FROM information_schema.columns
     WHERE table_schema = current_schema() AND table_name = $1 ORDER BY ordinal_position`,
    [table],
  );
  return rows.map((r) => ({ name: r.column_name, default: r.column_default }));
}

/** 열마다 실제 형식 이름 (예: numeric(15,2), timestamp with time zone) — 대상 DB 목록에서 읽음 */
async function pgColumnTypes(db: DbProvider, table: string): Promise<Map<string, string>> {
  const rows = await db.query<{ attname: string; t: string }>(
    `SELECT a.attname, format_type(a.atttypid, a.atttypmod) AS t
     FROM pg_attribute a
     JOIN pg_class c ON c.oid = a.attrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = current_schema() AND c.relname = $1 AND a.attnum > 0 AND NOT a.attisdropped`,
    [table],
  );
  return new Map(rows.map((r) => [r.attname, r.t]));
}

/** 표 사이 외래 키 (child → parent) */
async function pgForeignKeys(db: DbProvider): Promise<{ child: string; parent: string }[]> {
  const rows = await db.query<{ child: string; parent: string }>(
    `SELECT DISTINCT tc.table_name AS child, ccu.table_name AS parent
     FROM information_schema.table_constraints tc
     JOIN information_schema.constraint_column_usage ccu
       ON tc.constraint_name = ccu.constraint_name AND tc.table_schema = ccu.table_schema
     WHERE tc.constraint_type = 'FOREIGN KEY' AND tc.table_schema = current_schema()`,
  );
  return rows.filter((r) => r.child !== r.parent);
}

/** 부모 표가 먼저 오게 정렬 (순환이 있으면 남은 것을 이름순으로 뒤에) */
export function orderByDependencies(tables: string[], fks: { child: string; parent: string }[]): string[] {
  const set = new Set(tables);
  const parents = new Map<string, Set<string>>();
  for (const t of tables) parents.set(t, new Set());
  for (const fk of fks) if (set.has(fk.child) && set.has(fk.parent)) parents.get(fk.child)!.add(fk.parent);
  const out: string[] = [];
  const placed = new Set<string>();
  let progress = true;
  while (progress && out.length < tables.length) {
    progress = false;
    for (const t of [...tables].sort()) {
      if (placed.has(t)) continue;
      if ([...parents.get(t)!].every((p) => placed.has(p))) {
        out.push(t);
        placed.add(t);
        progress = true;
      }
    }
  }
  for (const t of [...tables].sort()) if (!placed.has(t)) out.push(t);
  return out;
}

/**
 * PostgreSQL 전체를 한 스냅숏으로 읽는다. 값은 모두 PostgreSQL 글자 표현(또는 null).
 * extra(tx)로 같은 스냅숏에서 다른 것(저장소 표 등)을 함께 읽을 수 있다.
 */
export async function dumpPostgres<T>(
  db: DbProvider,
  extra: (tx: DbProvider) => Promise<T>,
): Promise<{ tables: PgTableDump[]; serverVersion: string | null; extra: T }> {
  return db.transaction(async (tx) => {
    await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    await tx.query("SET LOCAL TimeZone = 'UTC'");
    await tx.query("SET LOCAL DateStyle = 'ISO, YMD'");
    const versionRows = await tx.query<{ server_version: string }>('SHOW server_version');
    const serverVersion = versionRows[0] ? String(Object.values(versionRows[0])[0] ?? '') || null : null;
    const tables: PgTableDump[] = [];
    for (const name of await listTables(tx)) {
      if (!IDENT_RE.test(name)) continue;
      const cols = (await pgColumns(tx, name)).map((c) => c.name).filter((c) => IDENT_RE.test(c));
      if (cols.length === 0) continue;
      const select = cols.map((c) => `${quoteIdent(c)}::text AS ${quoteIdent(c)}`).join(', ');
      const rows = await tx.query<Record<string, unknown>>(`SELECT ${select} FROM ${quoteIdent(name)}`);
      tables.push({
        name,
        columns: cols,
        rows: rows.map((r) => cols.map((c) => (r[c] === null || r[c] === undefined ? null : String(r[c])))),
      });
    }
    const more = await extra(tx);
    return { tables, serverVersion, extra: more };
  });
}

export function encodePgTable(t: PgTableDump): Buffer {
  const lines = [JSON.stringify({ table: t.name, columns: t.columns })];
  for (const row of t.rows) lines.push(JSON.stringify(row));
  return Buffer.from(`${lines.join('\n')}\n`, 'utf8');
}

export function decodePgTable(data: Buffer): PgTableDump {
  const lines = data.toString('utf8').split('\n').filter((l) => l.length > 0);
  const head = JSON.parse(lines[0] ?? '{}') as { table?: unknown; columns?: unknown };
  if (typeof head.table !== 'string' || !Array.isArray(head.columns) || !head.columns.every((c) => typeof c === 'string')) {
    throw new Error('PostgreSQL 표 백업의 머리 줄이 올바르지 않습니다');
  }
  const columns = head.columns as string[];
  quoteIdent(head.table);
  for (const c of columns) quoteIdent(c);
  const rows = lines.slice(1).map((l) => {
    const row = JSON.parse(l) as unknown;
    if (!Array.isArray(row) || row.length !== columns.length || !row.every((v) => v === null || typeof v === 'string')) {
      throw new Error(`표 ${head.table as string}의 행 모양이 올바르지 않습니다`);
    }
    return row as (string | null)[];
  });
  return { name: head.table, columns, rows };
}

export interface PgRestoreInput {
  tables: PgTableDump[];
  /** 백업 때 적용돼 있던 마이그레이션 (적용 순서) */
  migrations: { module: string; filename: string }[];
  expectedRows: Map<string, number>;
  dirs: MigrationDirs;
  /** 행을 다 넣은 뒤·남은 마이그레이션 전에 (저장소 ID 바꾸기 등) */
  afterData?: (tx: DbProvider) => Promise<void>;
  /** 이 프로그램이 더 새 버전일 때 남은 마이그레이션 실행 (같은 트랜잭션) */
  runPending?: (tx: DbProvider) => Promise<void>;
  /** 시험용: 단계마다 */
  onStep?: (step: string) => void | Promise<void>;
}

/** 한 트랜잭션으로 PostgreSQL을 백업 내용으로 바꾼다. 실패하면 아무것도 바뀌지 않는다. */
export async function restorePostgres(db: DbProvider, input: PgRestoreInput): Promise<{ tables: number; rows: number }> {
  const { FileMigrationRunner, applyDialect } = await import('@fieldstack/core');
  return db.transaction(async (tx) => {
    await tx.query("SET LOCAL DateStyle = 'ISO, YMD'");
    // 1. 지금 표를 지운다 (이 트랜잭션이 끝나기 전에는 다른 연결에 보이지 않음)
    for (const t of await listTables(tx)) {
      if (IDENT_RE.test(t)) await tx.query(`DROP TABLE IF EXISTS ${quoteIdent(t)} CASCADE`);
    }
    await input.onStep?.('dropped');
    // 2. 백업 때와 같은 표 만들기: _migrations 표 + 백업에 적힌 마이그레이션을 그 순서대로
    await new FileMigrationRunner(tx, '__restore__', path.join(input.dirs.coreDir, '__none__')).run();
    for (const m of input.migrations) {
      const file = migrationFilePath(m.module, m.filename, input.dirs);
      if (!file || !fs.existsSync(file)) throw new Error(`마이그레이션 파일이 이 프로그램에 없습니다: ${m.module}/${m.filename}`);
      const sql = applyDialect(fs.readFileSync(file, 'utf-8'), 'postgres');
      if (sql.trim()) await tx.query(sql);
    }
    await input.onStep?.('schema');
    // 3. 마이그레이션이 넣은 기본 행(설정 기본값 등)을 비우고 백업의 행만 넣는다 (부모 표 먼저)
    const present = new Set(await listTables(tx));
    const all = [...present].filter((t) => IDENT_RE.test(t));
    if (all.length > 0) await tx.query(`TRUNCATE TABLE ${all.map(quoteIdent).join(', ')} RESTART IDENTITY`);
    const byName = new Map(input.tables.map((t) => [t.name, t]));
    for (const t of input.tables) {
      if (!present.has(t.name)) throw new Error(`백업의 표 ${t.name}을(를) 마이그레이션으로 만들지 못했습니다`);
    }
    const order = orderByDependencies([...byName.keys()], await pgForeignKeys(tx));
    let rows = 0;
    for (const name of order) {
      const t = byName.get(name)!;
      const types = await pgColumnTypes(tx, name);
      const missing = t.columns.filter((c) => !types.has(c));
      if (missing.length > 0) throw new Error(`표 ${name}에 백업의 열이 없습니다: ${missing.join(', ')}`);
      if (t.rows.length === 0) continue;
      const colList = t.columns.map(quoteIdent).join(', ');
      // 글자 값을 열 형식으로 바꿔 넣는다 (형식 이름은 백업 파일이 아니라 대상 DB 목록에서 옴)
      const casts = t.columns.map((c) => types.get(c)!);
      const perRow = t.columns.length;
      const batch = Math.max(1, Math.floor(5000 / perRow));
      for (let i = 0; i < t.rows.length; i += batch) {
        const chunk = t.rows.slice(i, i + batch);
        const values: (string | null)[] = [];
        const tuples = chunk.map((row, r) => {
          values.push(...row);
          return `(${row.map((_, c) => `$${r * perRow + c + 1}::${casts[c]}`).join(', ')})`;
        });
        await tx.query(`INSERT INTO ${quoteIdent(name)} (${colList}) VALUES ${tuples.join(', ')}`, values);
      }
      rows += t.rows.length;
    }
    await input.onStep?.('data');
    // 4. 일련번호(SERIAL) 맞추기
    for (const name of order) {
      for (const c of await pgColumns(tx, name)) {
        if (!c.default?.startsWith('nextval(')) continue;
        await tx.query(
          `SELECT setval(pg_get_serial_sequence($1, $2), COALESCE((SELECT MAX(${quoteIdent(c.name)}) FROM ${quoteIdent(name)}), 0) + 1, false)`,
          [name, c.name],
        );
      }
    }
    // 5. 행 수 확인
    for (const [name, expected] of input.expectedRows) {
      const got = (await countRows(tx, [name]))[0]?.rows ?? -1;
      if (got !== expected) throw new Error(`표 ${name}의 행 수가 백업과 다릅니다 (백업 ${expected}, 넣은 뒤 ${got})`);
    }
    await input.onStep?.('verified');
    if (input.afterData) await input.afterData(tx);
    if (input.runPending) await input.runPending(tx);
    await input.onStep?.('migrated');
    return { tables: order.length, rows };
  });
}
