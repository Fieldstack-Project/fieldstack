import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { FileMigrationRunner, SqliteProvider, type DbProvider } from '@fieldstack/core';

import { EntryInputError, LedgerService } from './service.js';
import { UpdateEntrySchema } from './validation.js';
import { categoryAfterTypeChange, optionalFields } from '../frontend/entryRequest';
import { SecretBox } from '../../../apps/api/src/integrations/secret-box';
import { StorageService } from '../../../apps/api/src/storage/service';
import { createTestPg, pgliteProvider } from '../../../apps/api/src/test-support/pglite-db';

// 거래 수정·지운 카테고리·목록 순서 (SQLite · PostgreSQL)

const ROOT = path.resolve(__dirname, '..', '..', '..');
const USER = '0b6f1b9e-1111-4222-8333-444455556666';

let tmp: string;
const backends: { name: string; db: DbProvider; svc: LedgerService; close(): Promise<void> }[] = [];

async function add(name: string, db: DbProvider, close: () => Promise<void>): Promise<void> {
  await new FileMigrationRunner(db, 'core', path.join(ROOT, 'apps', 'api', 'src', 'migrations', 'core')).run();
  await new FileMigrationRunner(db, 'ledger', path.join(ROOT, 'modules', 'ledger', 'backend', 'migrations')).run();
  const dataRoot = path.join(tmp, name);
  const storage = new StorageService(db, new SecretBox({ env: {}, keyFile: path.join(dataRoot, 'secret.key') }), {
    localRoot: path.join(dataRoot, 'uploads'),
  });
  await storage.init();
  backends.push({ name, db, svc: new LedgerService(db, { dataRoot, legacyBaseDir: dataRoot }, storage), close });
}

beforeAll(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-ledger-entries-'));
  const sqlite = new SqliteProvider({ connectionString: path.join(tmp, 'fieldstack.db') });
  await sqlite.connect();
  await add('sqlite', sqlite, () => sqlite.disconnect());
  const pg = await createTestPg();
  const pgDb = pgliteProvider(pg);
  await pgDb.connect();
  await add('postgres', pgDb, () => pg.close());
}, 60_000);

afterAll(async () => {
  for (const b of backends) await b.close().catch(() => undefined);
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('거래 수정 창', () => {
  it('비운 카테고리·결제 수단·메모는 지워지고, 보내지 않은 칸은 그대로다', async () => {
    for (const { name, svc } of backends) {
      const cat = await svc.createCategory(USER, { name: '식비', type: 'expense' });
      const card = await svc.createPaymentMethod(USER, { name: '카드', type: 'credit_card' });
      const e = await svc.createEntry(USER, {
        date: '2026-10-01', amount: 1000, type: 'expense', description: '점심', categoryId: cat.id, paymentMethodId: card.id, notes: '메모',
      });
      const kept = await svc.updateEntry(USER, e.id, UpdateEntrySchema.parse({ amount: 2000 }));
      expect([kept?.categoryId, kept?.paymentMethodId, kept?.notes], name).toEqual([cat.id, card.id, '메모']);

      const body = optionalFields({ categoryId: '', paymentMethodId: '', notes: ' ' }, true);
      const cleared = await svc.updateEntry(USER, e.id, UpdateEntrySchema.parse(JSON.parse(JSON.stringify(body))));
      expect([cleared?.categoryId, cleared?.paymentMethodId, cleared?.notes, cleared?.amount], name).toEqual([null, null, null, 2000]);
    }
  });

  it('수입↔지출을 바꾸면 그 유형에 없는 카테고리는 비운다', () => {
    const cats = [{ id: 'food', type: 'expense' as const }, { id: 'pay', type: 'income' as const }, { id: 'etc', type: 'both' as const }];
    expect(categoryAfterTypeChange(cats, 'income', 'food')).toBe('');
    expect(categoryAfterTypeChange(cats, 'income', 'etc')).toBe('etc');
    expect(categoryAfterTypeChange(cats, 'expense', 'food')).toBe('food');
  });
});

describe('다른 사용자의 카테고리·결제 수단', () => {
  it('거래를 만들거나 고칠 때 넣을 수 없다', async () => {
    const OTHER = '0b6f1b9e-8888-4222-8333-444455556666';
    for (const { name, svc } of backends) {
      const cat = await svc.createCategory(OTHER, { name: '남의 것', type: 'expense' });
      const card = await svc.createPaymentMethod(OTHER, { name: '남의 카드', type: 'credit_card' });
      const base = { date: '2026-05-01', amount: 1000, type: 'expense' as const, description: 'x' };
      await expect(svc.createEntry(USER, { ...base, categoryId: cat.id }), name).rejects.toThrow('카테고리를 찾을 수 없습니다');
      await expect(svc.createEntry(USER, { ...base, paymentMethodId: card.id }), name).rejects.toThrow('결제 수단을 찾을 수 없습니다');

      const mine = await svc.createEntry(USER, base);
      await expect(svc.updateEntry(USER, mine.id, { categoryId: cat.id }), name).rejects.toThrow(EntryInputError);
      await expect(svc.updateEntry(USER, mine.id, { paymentMethodId: card.id }), name).rejects.toThrow(EntryInputError);
      expect((await svc.listEntries(USER, { year: 2026, month: 5, page: 1, limit: 20 })).items, name).toMatchObject([
        { id: mine.id, categoryId: null, paymentMethodId: null },
      ]);
    }
  });
});

describe('지운 카테고리', () => {
  it('그 거래들은 카테고리 없는 거래와 한 묶음이 된다', async () => {
    for (const { name, svc } of backends) {
      const base = { date: '2026-09-10', type: 'expense' as const, description: 'x' };
      const a = await svc.createCategory(USER, { name: 'A', type: 'expense' });
      const b = await svc.createCategory(USER, { name: 'B', type: 'expense' });
      const e = await svc.createEntry(USER, { ...base, amount: 100, categoryId: a.id });
      await svc.createEntry(USER, { ...base, amount: 200, categoryId: b.id });
      await svc.createEntry(USER, { ...base, amount: 400 });
      await svc.deleteCategory(USER, a.id);
      await svc.deleteCategory(USER, b.id);

      const summary = await svc.getSummary(USER, 2026, 9);
      expect(summary.byCategory, name).toEqual([{ categoryId: null, categoryName: null, type: 'expense', total: 700, count: 3 }]);
      expect((await svc.getEntry(USER, e.id))?.categoryId, name).toBeNull();
    }
  });
});

describe('가장 늦은 거래 날짜', () => {
  it('보고 있는 달과 상관없이 내 거래에서만 찾는다', async () => {
    const ME = '0b6f1b9e-6666-4222-8333-444455556666';
    for (const { name, svc } of backends) {
      expect((await svc.getSummary(ME, 2026, 9)).latestDate, name).toBeNull();
      await svc.createEntry(ME, { date: '2026-09-10', amount: 1, type: 'expense', description: 'x' });
      await svc.createEntry(ME, { date: '2027-03-31', amount: 1, type: 'expense', description: 'x' });
      await svc.createEntry(USER, { date: '2028-01-01', amount: 1, type: 'expense', description: 'x' });
      expect((await svc.getSummary(ME, 2026, 9)).latestDate, name).toBe('2027-03-31');
    }
  });
});

describe('목록 쪽 나누기', () => {
  it('같은 날 같은 시각에 들어온 거래(가져오기)도 쪽마다 겹치거나 빠지지 않는다', async () => {
    for (const { name, db, svc } of backends) {
      const ids: string[] = [];
      for (let i = 0; i < 9; i++) {
        ids.push((await svc.createEntry(USER, { date: '2026-08-01', amount: i + 1, type: 'expense', description: `${i}` })).id);
      }
      await db.query('UPDATE ledger_entries SET created_at = $1 WHERE date = $2', ['2026-08-01T00:00:00.000Z', '2026-08-01']);
      const seen: string[] = [];
      for (let page = 1; page <= 3; page++) {
        seen.push(...(await svc.listEntries(USER, { year: 2026, month: 8, page, limit: 3 })).items.map((e) => e.id));
      }
      expect(seen, name).toEqual([...ids].sort());
    }
  });
});

describe('내보낸 CSV 를 다시 가져오기', () => {
  it('다른 계정에 넣어도 수입·지출, 통화, 카테고리, 결제 수단, 태그가 그대로다', async () => {
    const NEW_USER = '0b6f1b9e-7777-4222-8333-444455556666';
    for (const { name, svc } of backends) {
      for (const u of [USER, NEW_USER]) {
        await svc.createCategory(u, { name: '구독료', type: 'expense' });
        await svc.createPaymentMethod(u, { name: '해외 카드', type: 'credit_card' });
      }
      const cat = (await svc.listCategories(USER)).find((c) => c.name === '구독료')!;
      const card = (await svc.listPaymentMethods(USER)).find((m) => m.name === '해외 카드')!;
      const base = { date: '2026-07-05', categoryId: cat.id, paymentMethodId: card.id };
      await svc.createEntry(USER, { ...base, amount: 10.99, currency: 'USD', type: 'expense', description: 'Cloud, "Pro"', notes: '메모', tags: ['업무', '정기 결제'] });
      await svc.createEntry(USER, { date: '2026-07-10', amount: 50000, type: 'income', description: '환급' });

      const csv = Buffer.from(await svc.exportEntriesCsv(USER, { year: 2026, month: 7 }), 'utf-8');
      const preview = await svc.importPreview(NEW_USER, csv);
      await svc.importCommit(NEW_USER, csv, preview.detectedMapping, true);
      const { items } = await svc.listEntries(NEW_USER, { year: 2026, month: 7, page: 1, limit: 20 });
      expect(items.map((e) => [e.date, e.type, e.amount, e.currency, e.categoryName, e.paymentMethodName, e.description, e.notes, e.tags]), name).toEqual([
        ['2026-07-10', 'income', 50000, 'KRW', null, null, '환급', null, []],
        ['2026-07-05', 'expense', 10.99, 'USD', '구독료', '해외 카드', 'Cloud, "Pro"', '메모', ['업무', '정기 결제']],
      ]);
    }
  });
});
