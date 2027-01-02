import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { FileMigrationRunner, SqliteProvider, type DbProvider } from '@fieldstack/core';

import { LedgerService } from './service.js';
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
