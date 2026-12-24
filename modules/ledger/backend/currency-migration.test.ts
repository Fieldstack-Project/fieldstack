import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { FileMigrationRunner, SqliteProvider, type DbProvider } from '@fieldstack/core';

import { LedgerService, type RatesLike } from './service.js';
import { SecretBox } from '../../../apps/api/src/integrations/secret-box';
import { StorageService } from '../../../apps/api/src/storage/service';
import { createTestPg, pgliteProvider } from '../../../apps/api/src/test-support/pglite-db';

// ── 기존 거래의 통화 채우기 + 통화별 합계 (단계 14) — SQLite·PostgreSQL(PGlite) ──
// 단계 13 까지의 DB(마이그레이션 001~003)에 거래를 넣은 뒤 004 를 적용한다.
// 예전 거래는 화면이 사용자 표시 통화로 보여 줬으므로 그 통화로, 표시 통화가 없으면 KRW 로 채운다.

const ROOT = path.resolve(__dirname, '..', '..', '..');
const LEDGER_MIGRATIONS = path.join(ROOT, 'modules', 'ledger', 'backend', 'migrations');
const USD_USER = '0b6f1b9e-1111-4222-8333-444455556666';
const PLAIN_USER = '0b6f1b9e-9999-4222-8333-444455556666';

/** USD→KRW 는 날짜의 일(日) + 1400, EUR 은 연결 안 됨 */
const rates: RatesLike = {
  async convert(amount, from, to, date) {
    if (from === to) return { amount, currency: to, quote: { rate: 1, rateDate: date ?? '', source: 'same' } };
    if (from === 'EUR' || to === 'EUR') throw new Error('offline');
    const r = from === 'USD' ? 1400 + Number((date ?? '2026-12-01').slice(8, 10)) : 1 / 1400;
    return { amount: Math.round(amount * r * (to === 'KRW' ? 1 : 100)) / (to === 'KRW' ? 1 : 100), currency: to, quote: { rate: r, rateDate: date ?? '', source: 'frankfurter' } };
  },
};

async function run(db: DbProvider, dataRoot: string) {
  await new FileMigrationRunner(db, 'core', path.join(ROOT, 'apps', 'api', 'src', 'migrations', 'core')).run();
  // 단계 13 시점의 가계부 (001~003 만)
  const old = path.join(dataRoot, 'ledger-old-migrations');
  fs.mkdirSync(old, { recursive: true });
  for (const f of fs.readdirSync(LEDGER_MIGRATIONS).filter((f) => f < '004')) fs.copyFileSync(path.join(LEDGER_MIGRATIONS, f), path.join(old, f));
  await new FileMigrationRunner(db, 'ledger', old).run();

  await db.query('INSERT INTO users (id, email, password_hash, currency) VALUES ($1, $2, $3, $4)', [USD_USER, 'u@example.test', 'x', 'USD']);
  await db.query('INSERT INTO users (id, email, password_hash) VALUES ($1, $2, $3)', [PLAIN_USER, 'p@example.test', 'x']);
  for (const [user, amount] of [[USD_USER, 12.5], [PLAIN_USER, 13900]] as const) {
    await db.query(`INSERT INTO ledger_entries (user_id, date, amount, type, description) VALUES ($1, '2026-12-03', $2, 'expense', '예전 거래')`, [user, amount]);
  }

  await new FileMigrationRunner(db, 'ledger', LEDGER_MIGRATIONS).run(); // 004 적용
  const filled = await db.query<{ user_id: string; currency: string; source_key: string | null; import_key: string | null }>(
    'SELECT user_id, currency, source_key, import_key FROM ledger_entries ORDER BY amount',
  );

  const storage = new StorageService(db, new SecretBox({ env: {}, keyFile: path.join(dataRoot, 'secret.key') }), { localRoot: path.join(dataRoot, 'uploads') });
  await storage.init();
  const svc = new LedgerService(db, { dataRoot, legacyBaseDir: dataRoot }, storage, {
    rates,
    currencyOf: async (id) => (id === USD_USER ? 'USD' : null),
  });
  const food = await svc.createCategory(PLAIN_USER, { name: '식비', type: 'expense', budgetLimit: 50000 });
  const usdNew = await svc.createEntry(USD_USER, { date: '2026-12-04', amount: 3, type: 'expense', description: '새 거래(기본 통화)' });
  await svc.createEntry(PLAIN_USER, { date: '2026-12-05', amount: 10, currency: 'USD', type: 'expense', categoryId: food.id, description: '해외 결제' });
  await svc.createEntry(PLAIN_USER, { date: '2026-12-06', amount: 20, currency: 'EUR', type: 'expense', categoryId: food.id, description: '환산 안 되는 통화' });
  await svc.createEntry(PLAIN_USER, { date: '2026-12-07', amount: 20000, type: 'expense', categoryId: food.id, description: '점심' });

  const summary = await svc.getSummary(PLAIN_USER, 2026, 12, { currency: 'KRW' });
  const list = await svc.listEntries(PLAIN_USER, { year: 2026, month: 12, page: 1, limit: 20, currency: 'KRW' });
  return { filled, usdNew, summary, list };
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-ledger-currency-'));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

async function check(result: Awaited<ReturnType<typeof run>>) {
  // 예전 거래: 사용자 표시 통화로 채움, 키는 비어 있음
  expect(result.filled).toEqual([
    { user_id: USD_USER, currency: 'USD', source_key: null, import_key: null },
    { user_id: PLAIN_USER, currency: 'KRW', source_key: null, import_key: null },
  ]);
  expect(result.usdNew.currency).toBe('USD');

  const s = result.summary;
  // 13900 + 10 USD×1405 + 20000, EUR 20 은 합계에 안 넣고 따로
  expect(s).toMatchObject({ currency: 'KRW', totalExpense: 13900 + 14050 + 20000, entryCount: 4 });
  expect(s.unconverted).toEqual([{ currency: 'EUR', income: 0, expense: 20, count: 1 }]);
  expect(s.conversions).toEqual([expect.objectContaining({ from: 'USD', to: 'KRW', count: 1, minRate: 1405, fromDate: '2026-12-05' })]);
  expect(s.byCurrency.map((b) => b.currency).sort()).toEqual(['EUR', 'KRW', 'USD']);
  // 예산: 분류별 합계 (환산된 값)
  expect(s.byCategory.find((c) => c.categoryName === '식비')).toMatchObject({ total: 14050 + 20000, type: 'expense' });

  const usd = result.list.items.find((e) => e.description === '해외 결제');
  expect(usd).toMatchObject({ amount: 10, currency: 'USD', converted: { amount: 14050, currency: 'KRW', rate: 1405, rateDate: '2026-12-05' } });
  expect(result.list.items.find((e) => e.description === '점심')?.converted).toBeUndefined();
}

describe('가계부 통화 (기존 거래 채우기 · 환산 합계)', () => {
  it('SQLite', async () => {
    const db = new SqliteProvider({ connectionString: path.join(tmp, 'sqlite', 'fs.db') });
    await db.connect();
    try {
      await check(await run(db, path.join(tmp, 'sqlite')));
    } finally {
      await db.disconnect();
    }
  }, 60_000);

  it('PostgreSQL (PGlite)', async () => {
    const pg = await createTestPg();
    const db = pgliteProvider(pg);
    await db.connect();
    try {
      await check(await run(db, path.join(tmp, 'pg')));
    } finally {
      await pg.close();
    }
  }, 60_000);
});
