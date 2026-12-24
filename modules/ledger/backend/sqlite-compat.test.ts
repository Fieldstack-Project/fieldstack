import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { FileMigrationRunner, SqliteProvider, type DbProvider } from '@fieldstack/core';

import { LedgerService } from './service.js';
import { SecretBox } from '../../../apps/api/src/integrations/secret-box';
import { StorageService } from '../../../apps/api/src/storage/service';
import { createTestPg, pgliteProvider } from '../../../apps/api/src/test-support/pglite-db';

// ── 가계부이 SQLite에서도 PostgreSQL과 같은 결과를 내는지 (단계 5) ─────────
// 같은 시나리오를 SQLite(파일)와 PostgreSQL(PGlite)에서 돌려서, id·시각을 뺀 결과를 비교한다.

const ROOT = path.resolve(__dirname, '..', '..', '..');
const MIGRATIONS = {
  core: path.join(ROOT, 'apps', 'api', 'src', 'migrations', 'core'),
  ledger: path.join(ROOT, 'modules', 'ledger', 'backend', 'migrations'),
};
const USER = '0b6f1b9e-1111-4222-8333-444455556666';
const OTHER = '0b6f1b9e-9999-4222-8333-444455556666';

async function migrate(db: DbProvider): Promise<void> {
  for (const [mod, dir] of Object.entries(MIGRATIONS)) {
    await new FileMigrationRunner(db, mod, dir).run();
  }
}

function strip<T>(value: T): T {
  // id·생성/수정 시각처럼 DB마다 다른 값은 비교에서 뺀다
  return JSON.parse(
    JSON.stringify(value, (key, v: unknown) =>
      /^(id|.*Id|createdAt|updatedAt|created_at|updated_at|receiptPath)$/.test(key) && v !== null ? '<x>' : v,
    ),
  ) as T;
}

async function ledgerScenario(db: DbProvider, dataRoot: string) {
  const storage = new StorageService(db, new SecretBox({ env: {}, keyFile: path.join(dataRoot, 'secret.key') }), {
    localRoot: path.join(dataRoot, 'uploads'),
  });
  await storage.init();
  const svc = new LedgerService(db, { dataRoot, legacyBaseDir: dataRoot }, storage);
  const food = await svc.createCategory(USER, { name: '식비', type: 'expense', budgetLimit: 300000 });
  const salary = await svc.createCategory(USER, { name: '월급', type: 'income' });
  const card = await svc.createPaymentMethod(USER, { name: '카드', type: 'credit_card' });
  await svc.createCategory(OTHER, { name: '남의 것', type: 'expense' });

  const e1 = await svc.createEntry(USER, {
    date: '2026-12-01', amount: 12000, type: 'expense', categoryId: food.id, description: '점심',
    paymentMethodId: card.id, tags: ['외식', '평일'],
  });
  await svc.createEntry(USER, { date: '2026-12-15', amount: 3500000, type: 'income', categoryId: salary.id, description: '12월 월급' });
  await svc.createEntry(USER, { date: '2026-11-30', amount: 8000.5, type: 'expense', categoryId: food.id, description: '11월' });
  await svc.createEntry(USER, { date: '2027-01-01', amount: 1, type: 'expense', description: '내년' });

  const dec = await svc.listEntries(USER, { year: 2026, month: 12, page: 1, limit: 20 });
  const decExpense = await svc.listEntries(USER, { year: 2026, month: 12, type: 'expense', page: 1, limit: 20 });
  const byCategory = await svc.listEntries(USER, { categoryId: food.id, page: 1, limit: 1 });
  const year = await svc.listEntries(USER, { year: 2026, page: 2, limit: 2 });

  const updated = await svc.updateEntry(USER, e1.id, { amount: 13000 });
  const withReceipt = await svc.uploadReceipt(USER, e1.id, Buffer.from('fake-receipt'), 'r.png');
  const receiptFile = await svc.getReceipt(USER, e1.id);
  const summary = await svc.getSummary(USER, 2026, 12);
  const csv = await svc.exportEntriesCsv(USER, { year: 2026 });

  const importCsv = Buffer.from('날짜,금액,내용\n2026-12-20,4500,커피\n2026-12-01,13000,점심\n', 'utf-8');
  const preview = await svc.importPreview(USER, importCsv);
  const commit = await svc.importCommit(USER, importCsv, preview.detectedMapping, true);

  const updatedCategory = await svc.updateCategory(USER, food.id, { budgetLimit: null });
  const categories = await svc.listCategories(USER);
  const deleted = await svc.deleteEntry(USER, e1.id);
  const deletedAgain = await svc.deleteEntry(USER, e1.id);
  const otherCannotSee = await svc.getEntry(OTHER, (await svc.listEntries(USER, { page: 1, limit: 1 })).items[0]!.id);

  return {
    e1,
    dec,
    decExpense,
    byCategory,
    year,
    updated,
    receipt: { stored: withReceipt?.receiptPath?.startsWith('file:'), content: receiptFile ? receiptFile.data.toString('utf-8') : null },
    summary,
    csvLines: csv.split(/\r?\n/).length,
    preview: { total: preview.totalRows, dup: preview.duplicateCount, err: preview.errorCount },
    commit,
    updatedCategory,
    categories,
    deleted,
    deletedAgain,
    otherCannotSee,
  };
}

let tmp: string;
const backends: { name: string; db: DbProvider; close(): Promise<void> }[] = [];
const results: Record<string, Awaited<ReturnType<typeof ledgerScenario>>> = {};

beforeAll(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-sqlite-ledger-'));
  const sqlite = new SqliteProvider({ connectionString: path.join(tmp, 'sqlite', 'db', 'fieldstack.db') });
  await sqlite.connect();
  const pg = await createTestPg();
  const pgDb = pgliteProvider(pg);
  await pgDb.connect();
  backends.push({ name: 'sqlite', db: sqlite, close: () => sqlite.disconnect() });
  backends.push({ name: 'postgres', db: pgDb, close: () => pg.close() });
  for (const b of backends) {
    await migrate(b.db);
    await migrate(b.db); // 두 번 돌려도 문제 없음 (이미 적용된 것은 건너뜀)
    results[b.name] = await ledgerScenario(b.db, path.join(tmp, b.name));
  }
}, 60_000);

afterAll(async () => {
  for (const b of backends) await b.close().catch(() => undefined);
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('SQLite에서 가계부', () => {
  it('Core·가계부 마이그레이션이 SQLite에서 끝까지 적용된다', async () => {
    const rows = await backends[0]!.db.query<{ module: string; n: number }>(
      'SELECT module, COUNT(*) AS n FROM _migrations GROUP BY module ORDER BY module',
    );
    expect(rows).toEqual([
      { module: 'core', n: fs.readdirSync(MIGRATIONS.core).filter((f) => f.endsWith('.sql')).length },
      { module: 'ledger', n: 5 },
    ]);
  });

  it('결과가 PostgreSQL과 같다', () => {
    const sqlite = results['sqlite']!;
    expect(strip(sqlite)).toEqual(strip(results['postgres']));
    expect(sqlite.dec.total).toBe(2);
    expect(sqlite.decExpense.items.map((e) => e.description)).toEqual(['점심']);
    expect(sqlite.e1.tags).toEqual(['외식', '평일']);
    expect(sqlite.updated?.amount).toBe(13000);
    expect(sqlite.updated?.description).toBe('점심');
    expect(sqlite.receipt).toEqual({ stored: true, content: 'fake-receipt' });
    expect(sqlite.summary.totalIncome).toBe(3500000);
    expect(sqlite.preview).toEqual({ total: 2, dup: 1, err: 0 });
    expect(sqlite.commit).toMatchObject({ inserted: 1, skippedDuplicates: 1 });
    expect(sqlite.categories.every((c) => typeof c.isDefault === 'boolean')).toBe(true);
    expect(sqlite.deleted).toBe(true);
    expect(sqlite.deletedAgain).toBe(false);
    expect(sqlite.otherCannotSee).toBeNull();
  });
});
