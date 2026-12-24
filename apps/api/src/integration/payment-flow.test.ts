import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import express from 'express';
import { afterAll, describe, expect, it } from 'vitest';

import type { DbProvider } from '@fieldstack/core' with { 'resolution-mode': 'import' };

import { EventBus } from '../event-bus';
import { ExchangeRateService, type RateFetcher } from '../exchange-rate/rates';
import { SecretBox } from '../integrations/secret-box';
import { ServiceRegistry } from '../service-registry';
import { StorageService } from '../storage/service';
import { listenLocal } from '../test-support/listen';
import { createTestPg, pgliteProvider } from '../test-support/pglite-db';

// ── 단계 14 완료 기준 ──────────────────────────────────────────────
// 결제 예정 → (예정일 지남) → 확정(두 번·동시에) → CSV 가져오기 → 같은 CSV 다시 → 이벤트 다시 보내기를 거쳐도
// 같은 결제는 가계부에 한 번만 합산된다. 금액·날짜가 같은 별개 거래는 별개로 남고 사용자가 고를 수 있다.
// 가계부·구독 모듈을 앱과 같은 방식(createRouter + Event Bus + ServiceRegistry)으로 붙여 HTTP 로 시험한다.
// SQLite · PostgreSQL(PGlite) — TEST_POSTGRES_URL 이 있으면 실제 PostgreSQL 에서도.

const REPO = path.resolve(__dirname, '..', '..', '..', '..');
const CORE_MIGRATIONS = path.join(__dirname, '..', 'migrations', 'core');
const USER = '0b6f1b9e-1111-4222-8333-444455556666';
const OTHER = '0b6f1b9e-9999-4222-8333-444455556666';
const TEST_POSTGRES_URL = process.env['TEST_POSTGRES_URL'];

function ymdLocal(d: Date): string {
  return new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}
function addDays(s: string, n: number): string {
  const [y, m, d] = s.split('-').map(Number);
  return new Date(Date.UTC(y!, m! - 1, d! + n)).toISOString().slice(0, 10);
}

/** 가짜 환율 (외부 요청 없음): 날짜별 USD→KRW 1400, 최신 1450 */
function fakeFetcher(calls: string[]): RateFetcher {
  return {
    forDate: async (date, base, target) => {
      calls.push(`date:${date}:${base}>${target}`);
      return { amount: 1, base, date, rates: { [target]: base === 'USD' && target === 'KRW' ? 1400 : 1 / 1400 } };
    },
    latest: async (base, target) => {
      calls.push(`latest:${base}>${target}`);
      return { amount: 1, base, date: addDays(ymdLocal(new Date()), -1), rates: { [target]: base === 'USD' && target === 'KRW' ? 1450 : 1 / 1450 } };
    },
  };
}

interface Harness {
  call<T = unknown>(method: string, url: string, body?: unknown, headers?: Record<string, string>, user?: string): Promise<{ status: number; json: { success: boolean; data?: T; error?: string; code?: string } }>;
  csv(kind: 'preview' | 'commit', text: string, extra?: Record<string, unknown>): Promise<{ status: number; json: { success: boolean; data?: Record<string, unknown> & { rows?: PreviewRow[] }; error?: string } }>;
  scheduled: Map<string, () => Promise<void> | void>;
  db: DbProvider;
  close(): Promise<void>;
}

interface PreviewRow {
  rowIndex: number;
  status: string;
  defaultAction: string;
  defaultTarget: string | null;
  candidates: { id: string; kind: string; entryId: string | null; sourceKey: string | null }[];
  mapped: { description?: string };
}

async function migrate(db: DbProvider): Promise<void> {
  const { FileMigrationRunner } = await import('@fieldstack/core');
  await new FileMigrationRunner(db, 'core', CORE_MIGRATIONS).run();
  for (const m of ['ledger', 'subscription']) {
    await new FileMigrationRunner(db, m, path.join(REPO, 'modules', m, 'backend', 'migrations')).run();
  }
  for (const [id, email] of [[USER, 'u@example.test'], [OTHER, 'o@example.test']] as const) {
    await db.query('INSERT INTO users (id, email, password_hash) VALUES ($1, $2, $3)', [id, email, 'x']);
  }
}

async function startHarness(db: DbProvider, dataRoot: string): Promise<Harness> {
  await migrate(db);
  const storage = new StorageService(db, new SecretBox({ env: {}, keyFile: path.join(dataRoot, 'secret.key') }), {
    localRoot: path.join(dataRoot, 'uploads'),
  });
  await storage.init();
  const rateCalls: string[] = [];
  const scheduled = new Map<string, () => Promise<void> | void>();
  const services = {
    db,
    jwtManager: { verifyAccessToken: async (token: string) => ({ userId: token, email: `${token}@example.test` }) },
    dataPaths: { root: dataRoot, legacy: { workDir: path.join(dataRoot, 'old') } },
    storage,
    eventBus: EventBus.getInstance(),
    serviceRegistry: ServiceRegistry.getInstance(),
    scheduler: {
      register: (def: { name: string; handler: () => Promise<void> | void }) => void scheduled.set(def.name, def.handler),
      unregister: (name: string) => scheduled.delete(name),
    },
    exchangeRates: new ExchangeRateService(db, undefined, fakeFetcher(rateCalls)),
    prefs: { get: async () => ({ timezone: null, currency: null }) },
  };
  // 앱과 같게: 모듈마다 createRouter (Event Bus 받기·ServiceRegistry 등록이 여기서 됨)
  const ledgerMod = (await import(path.join(REPO, 'modules', 'ledger', 'backend', 'index.ts'))) as {
    createRouter(s: unknown): express.Router;
    shutdown(s: unknown): void;
  };
  const subMod = (await import(path.join(REPO, 'modules', 'subscription', 'backend', 'index.ts'))) as {
    createRouter(s: unknown): express.Router;
    shutdown(s: unknown): void;
  };
  const app = express();
  app.use(express.json());
  app.use('/api/ledger', ledgerMod.createRouter(services));
  app.use('/api/subscription', subMod.createRouter(services));
  const server = http.createServer(app);
  const port = await listenLocal(server);
  const base = `http://127.0.0.1:${port}`;

  return {
    db,
    scheduled,
    call: async (method, url, body, headers = {}, user = USER) => {
      const res = await fetch(base + url, {
        method,
        headers: { authorization: `Bearer ${user}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const text = await res.text();
      return { status: res.status, json: (text ? JSON.parse(text) : { success: res.ok }) as never };
    },
    csv: async (kind, text, extra = {}) => {
      const headers: Record<string, string> = { authorization: `Bearer ${USER}`, 'content-type': 'application/octet-stream' };
      if (kind === 'commit') {
        // 화면과 같게 한글 열 이름이 든 매핑을 encodeURIComponent 로
        headers['x-import-mapping'] = encodeURIComponent(JSON.stringify({ skipDuplicates: true, ...extra }));
      } else if (extra['mapping']) {
        headers['x-override-mapping'] = encodeURIComponent(JSON.stringify(extra['mapping']));
      }
      const res = await fetch(`${base}/api/ledger/import/${kind}`, { method: 'POST', headers, body: Buffer.from(text, 'utf-8') });
      return { status: res.status, json: (await res.json()) as never };
    },
    close: async () => {
      subMod.shutdown(services);
      ledgerMod.shutdown(services);
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

type Entry = { id: string; date: string; amount: number; currency: string; description: string; sourceKey: string | null; importKey: string | null; type: string };

async function entriesOf(h: Harness): Promise<Entry[]> {
  const r = await h.call<{ items: Entry[] }>('GET', '/api/ledger/entries?limit=100');
  return r.json.data!.items;
}

async function expenseOf(h: Harness, date: string): Promise<number> {
  const [y, m] = date.split('-').map(Number);
  const r = await h.call<{ summary: { totalExpense: number } }>('GET', `/api/ledger/summary?year=${y}&month=${m}&currency=KRW`);
  return r.json.data!.summary.totalExpense;
}

async function paymentRows(h: Harness, subscriptionId: string): Promise<{ due_date: unknown; status: string; ledger_entry_id: string | null }[]> {
  return h.db.query('SELECT due_date, status, ledger_entry_id FROM subscription_payments WHERE subscription_id = $1', [subscriptionId]);
}

async function scenario(h: Harness) {
  const today = ymdLocal(new Date());
  const D = addDays(today, -2); // 이번 예정일 (지났음)
  const billingDay = Number(D.slice(8, 10));
  const startedAt = addDays(D, -45);

  // ── 1. 예정: 구독 등록 → 예정일이 지나도 가계부에 아무것도 없다 ──
  const created = await h.call<{ id: string }>('POST', '/api/subscription/services', {
    serviceName: 'Netflix', currentAmount: 13900, currency: 'KRW', billingCycle: 'monthly', billingDay, startedAt,
  });
  expect(created.status).toBe(201);
  const subId = created.json.data!.id;
  // 예전부터 쓰던 구독처럼 (등록일 1주 전보다 앞선 예정일은 "확인 필요"에 안 나오므로 등록일을 시작일로)
  await h.db.query('UPDATE subscription_services SET created_at = $1 WHERE id = $2', [`${startedAt}T00:00:00.000Z`, subId]);
  const usd = await h.call<{ id: string }>('POST', '/api/subscription/services', {
    serviceName: 'Cloud', currentAmount: 10, currency: 'USD', billingCycle: 'monthly', billingDay: 1, startedAt,
  });
  expect(usd.status).toBe(201);

  for (const handler of h.scheduled.values()) await handler(); // 매시 작업(다음 결제일 옮기기) — 지출은 만들지 않음
  expect(await entriesOf(h)).toHaveLength(0);
  expect(await expenseOf(h, D)).toBe(0);

  const pending = await h.call<{ dueDate: string; status: string; subscriptionId: string; sourceKey: string }[]>('GET', '/api/subscription/payments/pending');
  const mine = pending.json.data!.filter((o) => o.subscriptionId === subId);
  const Dprev = mine.map((o) => o.dueDate).find((d) => d < D)!;
  expect(mine.map((o) => o.dueDate)).toEqual([Dprev, D]);
  expect(mine.every((o) => o.status === 'due')).toBe(true);
  // 오늘 등록한 구독(Cloud)은 등록 1주 전보다 앞선 지난 결제를 묻지 않음
  const cloudPending = pending.json.data!.filter((o) => o.subscriptionId === usd.json.data!.id);
  expect(cloudPending.every((o) => o.dueDate >= addDays(today, -7))).toBe(true);

  // ── 2. 확정: "결제됨" — 두 번, 그리고 동시에 세 번 눌러도 한 건 ──
  const first = await h.call<{ ledger: { status: string; entryId: string }; alreadyPaid: boolean }>(
    'POST', `/api/subscription/services/${subId}/payments/confirm`, { dueDate: D, ledger: 'create' },
  );
  expect(first.status).toBe(200);
  expect(first.json.data!.ledger.status).toBe('created');
  const netflixEntryId = first.json.data!.ledger.entryId;
  const again = await h.call<{ ledger: { status: string; entryId: string }; alreadyPaid: boolean }>(
    'POST', `/api/subscription/services/${subId}/payments/confirm`, { dueDate: D, ledger: 'create' },
  );
  expect(again.json.data).toMatchObject({ alreadyPaid: true, ledger: { status: 'existing', entryId: netflixEntryId } });
  const burst = await Promise.all(
    [1, 2, 3].map(() => h.call<{ ledger: { entryId: string } }>('POST', `/api/subscription/services/${subId}/payments/confirm`, { dueDate: D, ledger: 'create' })),
  );
  expect(burst.every((r) => r.status === 200 && r.json.data!.ledger.entryId === netflixEntryId)).toBe(true);
  expect((await entriesOf(h)).filter((e) => e.sourceKey === `subscription:${subId}:${D}`)).toHaveLength(1);
  expect(await expenseOf(h, D)).toBe(13900);

  // ── 3. CSV: 같은 결제 줄 + 금액·날짜가 같은 별개 거래 + 다른 거래 ──
  const csv = [
    '날짜,금액,내용',
    `${D},-13900,NETFLIX.COM 정기결제`,
    `${D},-13900,친구 송금`,
    `${D},-4500,커피`,
    `${D},-4500,커피`, // 같은 가게 같은 금액 두 번 (모든 열이 같음) — 별개 두 건
  ].join('\n');
  const preview = await h.csv('preview', csv);
  expect(preview.status).toBe(200);
  const rows = preview.json.data!.rows!;
  // NETFLIX 줄: 이미 확정된 구독 결제 거래에 연결이 기본
  expect(rows[0]).toMatchObject({ status: 'candidate', defaultAction: 'link', defaultTarget: `entry:${netflixEntryId}` });
  expect(rows[0]!.candidates[0]).toMatchObject({ kind: 'subscription', entryId: netflixEntryId });
  // 친구 송금: 같은 날 같은 금액이라 후보로는 보이지만 자동으로 합치지 않음 (새 거래가 기본)
  expect(rows[1]!.status).toBe('candidate');
  expect(rows[1]!.candidates.map((c) => c.id)).toContain(`entry:${netflixEntryId}`);
  expect(rows[1]!.defaultAction).toBe('new');
  expect(rows[2]!.defaultAction).toBe('new');
  expect(rows[3]!.defaultAction).toBe('new');

  // 사용자가 친구 송금 줄도 넷플릭스 거래에 연결하려 하면 — 한 거래에 두 줄은 안 됨
  const conflict = await h.csv('commit', csv, {
    mapping: preview.json.data!['detectedMapping'],
    decisions: [{ rowIndex: 1, action: 'link', target: `entry:${netflixEntryId}` }],
  });
  expect(conflict.status).toBe(400);
  expect(await entriesOf(h)).toHaveLength(1); // 실패한 가져오기는 아무것도 남기지 않음

  const commit = await h.csv('commit', csv, { mapping: preview.json.data!['detectedMapping'] });
  expect(commit.status).toBe(200);
  expect(commit.json.data).toMatchObject({ inserted: 3, linked: 1, skippedDuplicates: 1, subscriptionMatched: 1, errors: 0 });
  expect(await expenseOf(h, D)).toBe(13900 + 13900 + 4500 + 4500);

  // ── 4. 같은 CSV 다시 → 모두 "이미 가져옴", 하나도 안 늘어남 ──
  const preview2 = await h.csv('preview', csv);
  expect(preview2.json.data!.rows!.map((r) => r.status)).toEqual(['imported', 'imported', 'imported', 'imported']);
  const commit2 = await h.csv('commit', csv, { mapping: preview2.json.data!['detectedMapping'] });
  expect(commit2.json.data).toMatchObject({ inserted: 0, skippedDuplicates: 4 });

  // ── 5. 이벤트 다시 보내기 (재전송·재실행) → 같은 거래 ──
  const payload = {
    sourceKey: `subscription:${subId}:${D}`, subscriptionId: subId, userId: USER, serviceName: 'Netflix',
    amount: 13900, currency: 'KRW', date: D, dueDate: D, linkEntryId: null, priceHistoryId: null,
  };
  const replay = await EventBus.getInstance().emitAsync('subscription:payment', payload);
  EventBus.getInstance().emit('subscription:payment', payload);
  await new Promise((r) => setTimeout(r, 50));
  expect(replay).toEqual([{ entryId: netflixEntryId, created: false, linked: false }]);

  // ── 6. 반대 순서: 아직 확인 안 한 지난 결제를 CSV 가 먼저 맞춤 → 그 뒤 "결제됨"을 눌러도 새로 안 만듦 ──
  const csvPrev = ['날짜,금액,내용', `${addDays(Dprev, 1)},-13900,넷플릭스 Netflix`].join('\n');
  const pPrev = await h.csv('preview', csvPrev);
  expect(pPrev.json.data!.rows![0]).toMatchObject({ defaultAction: 'link', defaultTarget: `sub:subscription:${subId}:${Dprev}` });
  const cPrev = await h.csv('commit', csvPrev, { mapping: pPrev.json.data!['detectedMapping'] });
  expect(cPrev.json.data).toMatchObject({ inserted: 1, subscriptionMatched: 1 });
  const occPrev = (await h.call<{ dueDate: string; status: string; confirmedVia: string; ledgerEntryId: string }[]>(
    'GET', `/api/subscription/payments?from=${Dprev}&to=${Dprev}`,
  )).json.data!.find((o) => o.dueDate === Dprev)!;
  expect(occPrev).toMatchObject({ status: 'paid', confirmedVia: 'csv' });
  const confirmPrev = await h.call<{ alreadyPaid: boolean; ledger: { status: string; entryId: string } }>(
    'POST', `/api/subscription/services/${subId}/payments/confirm`, { dueDate: Dprev, ledger: 'create' },
  );
  expect(confirmPrev.json.data).toMatchObject({ alreadyPaid: true, ledger: { status: 'existing', entryId: occPrev.ledgerEntryId } });
  expect(await h.csv('commit', csvPrev, { mapping: pPrev.json.data!['detectedMapping'] }).then((r) => r.json.data)).toMatchObject({ inserted: 0 });

  // ── 최종: 같은 결제는 한 번씩 ──
  const all = await entriesOf(h);
  expect(all.filter((e) => e.sourceKey === `subscription:${subId}:${D}`)).toHaveLength(1);
  expect(all.filter((e) => e.sourceKey === `subscription:${subId}:${Dprev}`)).toHaveLength(1);
  expect(all).toHaveLength(5); // 넷플릭스 D · 친구 송금 · 커피 2 · 넷플릭스 Dprev
  expect(await paymentRows(h, subId)).toHaveLength(2);
  const cumulative = await h.call<{ confirmedCount: number; confirmedByCurrency: { currency: string; amount: number }[] }>(
    'GET', `/api/subscription/services/${subId}/cumulative`,
  );
  expect(cumulative.json.data).toMatchObject({ confirmedCount: 2, confirmedByCurrency: [{ currency: 'KRW', amount: 27800 }] });
  const sameMonth = D.slice(0, 7) === addDays(Dprev, 1).slice(0, 7);
  expect(await expenseOf(h, D)).toBe(13900 + 13900 + 4500 + 4500 + (sameMonth ? 13900 : 0));

  // ── 통화: 구독 요약은 USD 를 최신 환율로 환산해서 더함, 가계부 USD 거래는 거래일 환율로 ──
  const summary = await h.call<{ currency: string; totalMonthly: number; byCurrency: { currency: string; rate: number | null }[] }>(
    'GET', '/api/subscription/summary?currency=KRW',
  );
  expect(summary.json.data).toMatchObject({ currency: 'KRW', totalMonthly: 13900 + 14500 });
  expect(summary.json.data!.byCurrency.find((b) => b.currency === 'USD')?.rate).toBe(1450);
  const usdEntry = await h.call('POST', '/api/ledger/entries', { date: D, amount: 10, currency: 'USD', type: 'expense', description: '앱' });
  expect(usdEntry.status).toBe(201);
  const [y, m] = D.split('-').map(Number);
  const ls = await h.call<{ summary: { totalExpense: number; conversions: { from: string; minRate: number }[]; byCurrency: { currency: string }[] } }>(
    'GET', `/api/ledger/summary?year=${y}&month=${m}&currency=KRW`,
  );
  const usdLine = ls.json.data!.summary.conversions.find((c) => c.from === 'USD');
  if (D < today) expect(usdLine?.minRate).toBe(1400);
  expect(ls.json.data!.summary.byCurrency.map((b) => b.currency).sort()).toEqual(['KRW', 'USD']);

  // 다른 사용자는 아무것도 못 봄
  const otherPending = await h.call<unknown[]>('GET', '/api/subscription/payments/pending', undefined, {}, OTHER);
  expect(otherPending.json.data).toEqual([]);
  const otherConfirm = await h.call('POST', `/api/subscription/services/${subId}/payments/confirm`, { dueDate: D, ledger: 'create' }, {}, OTHER);
  expect(otherConfirm.status).toBe(404);

  // 가계부 거래를 지우면 구독 쪽 연결만 끊기고 다시 만들지 않음
  expect((await h.call('DELETE', `/api/ledger/entries/${netflixEntryId}`)).status).toBeLessThan(300);
  const occD = (await h.call<{ dueDate: string; status: string; ledgerEntryId: string | null; ledgerMode: string }[]>(
    'GET', `/api/subscription/payments?from=${D}&to=${D}`,
  )).json.data!.find((o) => o.dueDate === D)!;
  expect(occD).toMatchObject({ status: 'paid', ledgerEntryId: null, ledgerMode: 'none' });

  return { D, Dprev };
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-payment-flow-'));
afterAll(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

describe('결제 예정 → 확정 → CSV 재입력 → 이벤트 재실행 (같은 결제는 한 번만)', () => {
  it('SQLite', async () => {
    const { SqliteProvider } = await import('@fieldstack/core');
    const db = new SqliteProvider({ connectionString: path.join(tmpRoot, 'sqlite', 'fs.db') });
    await db.connect();
    const h = await startHarness(db, path.join(tmpRoot, 'sqlite'));
    try {
      await scenario(h);
    } finally {
      await h.close();
      await db.disconnect();
    }
  }, 60_000);

  it('PostgreSQL (PGlite)', async () => {
    const pg = await createTestPg();
    const db = pgliteProvider(pg);
    await db.connect();
    const h = await startHarness(db, path.join(tmpRoot, 'pglite'));
    try {
      await scenario(h);
    } finally {
      await h.close();
      await pg.close();
    }
  }, 60_000);

  it.skipIf(!TEST_POSTGRES_URL)('PostgreSQL (실제 서버, TEST_POSTGRES_URL)', async () => {
    const { PostgresProvider } = await import('@fieldstack/core');
    // 시험마다 새 DB 를 만들고 끝나면 지운다 (주어진 DB 의 기존 표는 건드리지 않음)
    const admin = new PostgresProvider({ connectionString: TEST_POSTGRES_URL ?? '' });
    await admin.connect();
    const name = `fs_step14_${Date.now().toString(36)}`;
    await admin.query(`CREATE DATABASE ${name}`);
    const url = new URL(TEST_POSTGRES_URL ?? '');
    url.pathname = `/${name}`;
    const db = new PostgresProvider({ connectionString: url.toString() });
    await db.connect();
    const h = await startHarness(db, path.join(tmpRoot, 'pg'));
    try {
      await scenario(h);
      const v = await db.query<{ v: string }>('SHOW server_version');
      console.log(`[payment-flow] 실제 PostgreSQL ${v[0]?.v} 에서 통과`);
    } finally {
      await h.close();
      await db.disconnect();
      await admin.query(`DROP DATABASE IF EXISTS ${name}`);
      await admin.disconnect();
    }
  }, 120_000);
});
