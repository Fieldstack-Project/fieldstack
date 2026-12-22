import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { FileMigrationRunner, SqliteProvider, type DbProvider } from '@fieldstack/core';

import { createLedgerRouter } from './routes.js';
import { LedgerService } from './service.js';
import { SecretBox } from '../../../apps/api/src/integrations/secret-box';
import { StorageService } from '../../../apps/api/src/storage/service';
import { createTestPg, pgliteProvider } from '../../../apps/api/src/test-support/pglite-db';

// ── 영수증 + 저장소 (단계 11 완료 기준) ─────────────────────────
// 기본 저장소를 NAS로 바꾼 뒤 NAS가 끊기면: 영수증 올리기·NAS 영수증 열기만 503(다시 시도 가능),
// 로컬에 있던 기존 영수증(6단계 키 포함)은 계속 열리고 다른 가계부 기능도 그대로. 다시 연결하면 재시도가 된다.
// SQLite와 PostgreSQL(PGlite) 둘 다.

const ROOT = path.resolve(__dirname, '..', '..', '..');
const MIGRATIONS = {
  core: path.join(ROOT, 'apps', 'api', 'src', 'migrations', 'core'),
  ledger: path.join(ROOT, 'modules', 'ledger', 'backend', 'migrations'),
};
const USER = '0b6f1b9e-1111-4222-8333-444455556666';

let tmp: string;
const dbs: { name: string; db: DbProvider; close: () => Promise<void> }[] = [];

beforeAll(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-ledger-storage-'));
  const sqlite = new SqliteProvider({ connectionString: path.join(tmp, 'ledger.db') });
  await sqlite.connect();
  const pg = await createTestPg();
  const pgDb = pgliteProvider(pg);
  await pgDb.connect();
  dbs.push({ name: 'sqlite', db: sqlite, close: () => sqlite.disconnect() });
  dbs.push({ name: 'postgres', db: pgDb, close: async () => { await pgDb.disconnect(); await pg.close(); } });
  for (const b of dbs) {
    for (const [mod, dir] of Object.entries(MIGRATIONS)) await new FileMigrationRunner(b.db, mod, dir).run();
  }
}, 60_000);

afterAll(async () => {
  for (const b of dbs) await b.close().catch(() => undefined);
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function scenario(db: DbProvider, name: string) {
  const dataRoot = path.join(tmp, name);
  const nas = path.join(dataRoot, 'nas');
  fs.mkdirSync(nas, { recursive: true });
  const storage = new StorageService(db, new SecretBox({ env: {}, keyFile: path.join(dataRoot, 'secret.key') }), {
    localRoot: path.join(dataRoot, 'uploads'),
    timeoutMs: 3000,
  });
  await storage.init();
  const svc = new LedgerService(db, { dataRoot, legacyBaseDir: path.join(dataRoot, 'old-workdir') }, storage);
  storage.registerKind({ module: 'ledger', kind: 'receipt', label: '영수증', folder: 'receipts', listRefs: () => svc.listReceiptRefs() });

  const app = express();
  app.use('/api/ledger', createLedgerRouter(svc, { verifyAccessToken: async () => ({ userId: USER, email: 'u@example.test' }) }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/ledger`;
  const H = { Authorization: 'Bearer x' };
  const get = async (p: string) => {
    const r = await fetch(`${base}${p}`, { headers: H });
    return { status: r.status, text: await r.text(), cache: r.headers.get('cache-control'), type: r.headers.get('content-type') };
  };
  const upload = async (id: string, body: string, filename: string) => {
    const r = await fetch(`${base}/entries/${id}/receipt`, { method: 'POST', headers: { ...H, 'Content-Type': 'application/octet-stream', 'X-Filename': filename }, body });
    return { status: r.status, body: (await r.json()) as { code?: string; retryable?: boolean; storage?: string; error?: string } };
  };

  try {
    const out: Record<string, unknown> = {};
    // 6단계 키 영수증 (예전 앱이 만든 것 — receipt_path 'uploads/ledger/receipts/<id>.jpg')
    const old = await svc.createEntry(USER, { date: '2026-12-01', amount: 5000, type: 'expense', description: '예전' });
    fs.mkdirSync(path.join(dataRoot, 'uploads', 'ledger', 'receipts'), { recursive: true });
    fs.writeFileSync(path.join(dataRoot, 'uploads', 'ledger', 'receipts', `${old.id}.jpg`), 'old-bytes');
    await db.query('UPDATE ledger_entries SET receipt_path = $1 WHERE id = $2', [`uploads/ledger/receipts/${old.id}.jpg`, old.id]);

    // 새 영수증 (기본 = 로컬)
    const local = await svc.createEntry(USER, { date: '2026-12-02', amount: 6000, type: 'expense', description: '로컬' });
    out.uploadLocal = (await upload(local.id, 'local-bytes', 'l.png')).status;

    // 기본 저장소를 NAS로
    const nasId = await storage.createBackend('nas', { name: '집 NAS', nas: { path: nas } });
    out.nasTest = (await storage.testBackend(nasId, { initialize: true })).ok;
    await storage.setRule('*', nasId);
    const onNas = await svc.createEntry(USER, { date: '2026-12-03', amount: 7000, type: 'expense', description: 'NAS' });
    out.uploadNas = (await upload(onNas.id, 'nas-bytes', 'n.pdf')).status;

    // NAS 끊김 (폴더 이름 바꾸기)
    fs.renameSync(nas, `${nas}-gone`);
    const fresh = await svc.createEntry(USER, { date: '2026-12-04', amount: 8000, type: 'expense', description: '끊긴 동안' });
    const failed = await upload(fresh.id, 'new-bytes', 'f.jpg');
    out.outage = {
      upload: { status: failed.status, code: failed.body.code, retryable: failed.body.retryable, storage: failed.body.storage, hidesPath: !String(failed.body.error).includes(nas) },
      entryUnchanged: (await svc.getEntry(USER, fresh.id))?.receiptPath ?? null,
      oldOpens: await get(`/entries/${old.id}/receipt`),
      localOpens: (await get(`/entries/${local.id}/receipt`)).text,
      nasReceipt: (await get(`/entries/${onNas.id}/receipt`)).status,
      deleteNas: (await fetch(`${base}/entries/${onNas.id}/receipt`, { method: 'DELETE', headers: H })).status,
      nasStillLinked: Boolean((await svc.getEntry(USER, onNas.id))?.receiptPath),
      list: (await get('/entries?year=2026&month=12')).status,
      summary: (await get('/summary?year=2026&month=12')).status,
    };

    // 다시 연결 → 재시도 성공
    fs.renameSync(`${nas}-gone`, nas);
    out.retry = {
      upload: (await upload(fresh.id, 'new-bytes', 'f.jpg')).status,
      read: (await get(`/entries/${fresh.id}/receipt`)).text,
      nasReceipt: (await get(`/entries/${onNas.id}/receipt`)).text,
      // 기본값을 다시 로컬로 바꿔도 NAS 영수증은 NAS에서 열림
    };
    await storage.setRule('*', null);
    out.afterDefaultBack = {
      nas: (await get(`/entries/${onNas.id}/receipt`)).text,
      old: (await get(`/entries/${old.id}/receipt`)).text,
    };
    return out;
  } finally {
    await new Promise((r) => server.close(r));
  }
}

describe('영수증과 저장소 연결 실패', () => {
  const results: Record<string, Record<string, unknown>> = {};

  it('SQLite와 PostgreSQL에서 같은 결과', async () => {
    for (const b of dbs) results[b.name] = await scenario(b.db, b.name);
    expect(results['sqlite']).toEqual(results['postgres']);
  }, 60_000);

  it('NAS가 끊기면 그 작업만 503, 기존 영수증은 계속 열리고, 다시 연결하면 재시도가 된다', () => {
    const o = results['sqlite']!;
    expect(o.uploadLocal).toBe(200);
    expect(o.nasTest).toBe(true);
    expect(o.uploadNas).toBe(200);
    expect(o.outage).toEqual({
      upload: { status: 503, code: 'STORAGE_UNAVAILABLE', retryable: true, storage: '집 NAS', hidesPath: true },
      entryUnchanged: null,
      oldOpens: { status: 200, text: 'old-bytes', cache: 'private, no-store', type: 'image/jpeg' },
      localOpens: 'local-bytes',
      nasReceipt: 503,
      deleteNas: 503,
      nasStillLinked: true,
      list: 200,
      summary: 200,
    });
    expect(o.retry).toEqual({ upload: 200, read: 'new-bytes', nasReceipt: 'nas-bytes' });
    expect(o.afterDefaultBack).toEqual({ nas: 'nas-bytes', old: 'old-bytes' });
  });
});
