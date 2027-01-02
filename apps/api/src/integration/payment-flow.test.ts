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

/** 가짜 환율 (외부 요청 없음): 날짜별 USD→KRW 1400 · EUR→KRW 1500, 최신 USD→KRW 1450 */
function fakeFetcher(calls: string[]): RateFetcher {
  const onDate = (base: string, target: string) =>
    base === 'USD' && target === 'KRW' ? 1400 : base === 'EUR' && target === 'KRW' ? 1500 : 1 / 1400;
  return {
    forDate: async (date, base, target) => {
      calls.push(`date:${date}:${base}>${target}`);
      return { amount: 1, base, date, rates: { [target]: onDate(base, target) } };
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

  // 결제 확인 창의 "기존 거래에 연결" 후보 (화면은 frontend/ledgerCandidates.ts 가 이 모양으로 읽는다)
  const cand = await h.call<{ available: boolean; candidates: { entryId: string; sourceKey: string | null }[] }>(
    'GET', `/api/subscription/services/${subId}/payments/candidates?dueDate=${Dprev}&amount=13900&currency=KRW&date=${D}`,
  );
  const friend = (await entriesOf(h)).find((e) => e.description === '친구 송금')!;
  expect(cand.json.data!.available).toBe(true);
  expect(Object.fromEntries(cand.json.data!.candidates.map((c) => [c.entryId, c.sourceKey]))).toEqual({
    [friend.id]: null,
    [netflixEntryId]: `subscription:${subId}:${D}`,
  });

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

// ── 단계 14 추가: 해외 결제의 실제 청구 금액 ─────────────────────────────
// 카드사가 실제로 청구한 금액(카드사 환율·수수료 포함)이 적혀 있으면 합계·목록·캘린더가 기준 환율 환산 대신 그 금액을 쓴다.
// 다른 달(2026-03·05·06·07)을 써서 위 시나리오 합계와 섞이지 않게 한다.

type SettledEntry = Entry & {
  settledAmount: number | null;
  settledCurrency: string | null;
  converted?: { amount: number; currency: string; kind: string } | null;
};
type LedgerSummaryLite = {
  totalExpense: number;
  settled: { from: string; to: string; count: number; original: number; amount: number }[];
  conversions: { from: string; count: number }[];
};

async function settledScenario(h: Harness) {
  const add = async (body: Record<string, unknown>) => {
    const r = await h.call<{ entry: SettledEntry }>('POST', '/api/ledger/entries', { type: 'expense', ...body });
    expect(r.status).toBe(201);
    return r.json.data!.entry;
  };
  const put = async (id: string, body: Record<string, unknown>) =>
    (await h.call<{ entry: SettledEntry }>('PUT', `/api/ledger/entries/${id}`, body)).json.data!.entry;
  const get = async (id: string) => (await h.call<{ entry: SettledEntry }>('GET', `/api/ledger/entries/${id}`)).json.data!.entry;
  const summaryOf = async (ym: string) => {
    const [y, m] = ym.split('-').map(Number);
    return (await h.call<{ summary: LedgerSummaryLite }>('GET', `/api/ledger/summary?year=${y}&month=${m}&currency=KRW`)).json.data!.summary;
  };

  // ── 1. 가계부: 실제 청구 금액 있음/없음 섞기 ──
  const e1 = await add({ date: '2026-03-10', amount: 45.5, currency: 'USD', description: 'Figma', settledAmount: 62310, settledCurrency: 'KRW' });
  const e2 = await add({ date: '2026-03-11', amount: 10, currency: 'USD', description: 'App' }); // 기준 환율 1400
  await add({ date: '2026-03-12', amount: 5000, description: '커피' }); // KRW
  // 실제 청구 금액을 표시 통화와 다른 통화(EUR)로 적음 → 그 금액을 기준 환율로 환산 (30 EUR × 1500)
  const e4 = await add({ date: '2026-03-13', amount: 20, currency: 'USD', description: 'Hosting', settledAmount: 30, settledCurrency: 'EUR' });
  // 원통화와 같은 통화로 적음 → 무시 (7 USD × 1400)
  const e5 = await add({ date: '2026-03-14', amount: 7, currency: 'USD', description: 'Domain', settledAmount: 8, settledCurrency: 'USD' });
  // 통화를 안 주면 표시 통화(KRW)
  const e6 = await add({ date: '2026-03-15', amount: 3, currency: 'USD', description: 'Icon', settledAmount: 4400 });

  expect(e1).toMatchObject({ settledAmount: 62310, settledCurrency: 'KRW' });
  expect(e2).toMatchObject({ settledAmount: null, settledCurrency: null });
  expect(e4).toMatchObject({ settledAmount: 30, settledCurrency: 'EUR' });
  expect(e5).toMatchObject({ settledAmount: null, settledCurrency: null });
  expect(e6).toMatchObject({ settledAmount: 4400, settledCurrency: 'KRW' });

  let s = await summaryOf('2026-03');
  expect(s.totalExpense).toBe(62310 + 14000 + 5000 + 45000 + 9800 + 4400);
  expect(s.settled).toEqual([{ from: 'USD', to: 'KRW', count: 2, original: 48.5, amount: 62310 + 4400 }]);
  expect(s.conversions.find((c) => c.from === 'USD')?.count).toBe(2); // e2·e5
  expect(s.conversions.find((c) => c.from === 'EUR')?.count).toBe(1); // e4 (실제 청구 금액에서)

  // 목록: 실제 청구 금액은 kind 'settled', 환산은 'rate'
  const list = (await h.call<{ items: SettledEntry[] }>('GET', '/api/ledger/entries?year=2026&month=3&currency=KRW&limit=100')).json.data!.items;
  const byId = new Map(list.map((e) => [e.id, e]));
  expect(byId.get(e1.id)?.converted).toMatchObject({ amount: 62310, currency: 'KRW', kind: 'settled' });
  expect(byId.get(e2.id)?.converted).toMatchObject({ amount: 14000, kind: 'rate' });
  expect(byId.get(e4.id)?.converted).toMatchObject({ amount: 45000, kind: 'settled-rate' });

  // 수정: 지우기(null) → 기준 환율로 돌아감 / 원통화를 청구 통화로 바꾸면 비워짐 / 다른 칸만 고치면 그대로
  expect((await put(e1.id, { settledAmount: null }))).toMatchObject({ settledAmount: null });
  expect((await put(e4.id, { currency: 'EUR' }))).toMatchObject({ currency: 'EUR', settledAmount: null });
  expect((await put(e6.id, { description: 'Icons' }))).toMatchObject({ settledAmount: 4400 });
  expect((await put(e2.id, { settledAmount: 14650, settledCurrency: 'KRW' }))).toMatchObject({ settledAmount: 14650 });
  s = await summaryOf('2026-03');
  expect(s.totalExpense).toBe(63700 + 14650 + 5000 + 30000 + 9800 + 4400);
  expect(s.settled[0]).toMatchObject({ count: 2, amount: 14650 + 4400 });
  expect((await h.call('POST', '/api/ledger/entries', { type: 'expense', date: '2026-03-16', amount: 1, currency: 'USD', settledAmount: -5 })).status).toBe(400);

  // ── 2. 구독 "결제됨" 확인 창의 실제 청구 금액 → 가계부·캘린더 ──
  const sub = await h.call<{ id: string }>('POST', '/api/subscription/services', {
    serviceName: 'Figma Pro', currentAmount: 20, currency: 'USD', billingCycle: 'monthly', billingDay: 15, startedAt: '2026-04-15',
  });
  expect(sub.status).toBe(201);
  const subId = sub.json.data!.id;
  type Confirm = { ledger: { status: string; entryId: string | null }; occurrence: { settledAmount: number | null; settledCurrency: string | null } };
  const confirm = (body: Record<string, unknown>) =>
    h.call<Confirm>('POST', `/api/subscription/services/${subId}/payments/confirm`, body);
  type Cal = { totals: { expected: { total: number }; paid: { total: number; settledCount: number; unconverted: unknown[] } } };
  const cal = async (month: string) => (await h.call<Cal>('GET', `/api/subscription/calendar?month=${month}&currency=KRW`)).json.data!.totals;

  // 5월: 표시 통화로 적음 → 가계부 거래에도 같이, 캘린더 결제됨 합계는 그 금액
  const may = await confirm({ dueDate: '2026-05-15', ledger: 'create', settledAmount: 28900, settledCurrency: 'KRW' });
  expect(may.status).toBe(200);
  expect(may.json.data!.occurrence).toMatchObject({ settledAmount: 28900, settledCurrency: 'KRW' });
  expect(may.json.data!.ledger.status).toBe('created');
  const mayEntry = await get(may.json.data!.ledger.entryId!);
  expect(mayEntry).toMatchObject({ amount: 20, currency: 'USD', settledAmount: 28900, settledCurrency: 'KRW' });
  expect(await cal('2026-05')).toMatchObject({ expected: { total: 28000 }, paid: { total: 28900, settledCount: 1 } });
  expect((await summaryOf('2026-05')).totalExpense).toBe(28900);
  // 두 번 눌러도 한 건, 값은 처음 그대로
  const mayAgain = await confirm({ dueDate: '2026-05-15', ledger: 'create', settledAmount: 99999, settledCurrency: 'KRW' });
  expect(mayAgain.json.data!.occurrence.settledAmount).toBe(28900);

  // 6월: 결제 통화와 같은 통화로 적음 → 무시, 기준 환율 (가계부에 안 남김)
  const jun = await confirm({ dueDate: '2026-06-15', ledger: 'none', settledAmount: 21, settledCurrency: 'USD' });
  expect(jun.json.data!.occurrence).toMatchObject({ settledAmount: null, settledCurrency: null });
  expect(await cal('2026-06')).toMatchObject({ paid: { total: 28000, settledCount: 0 } });

  // 7월: 표시 통화와 다른 통화(EUR)로 적음 → 그 금액을 기준 환율로 (19 EUR × 1500)
  const jul = await confirm({ dueDate: '2026-07-15', ledger: 'create', settledAmount: 19, settledCurrency: 'EUR' });
  expect(jul.json.data!.occurrence).toMatchObject({ settledAmount: 19, settledCurrency: 'EUR' });
  expect(await cal('2026-07')).toMatchObject({ paid: { total: 28500, settledCount: 0 } });
  expect((await summaryOf('2026-07')).totalExpense).toBe(28500);

  // 통화 없이 금액만 → 400
  expect((await confirm({ dueDate: '2026-08-15', ledger: 'none', settledAmount: 100 })).status).toBe(400);

  // 8월: 기존 거래에 연결 — 거래에 실제 청구 금액이 없으면 확인 창 값을 채움
  const aug = await add({ date: '2026-08-15', amount: 20, currency: 'USD', description: 'FIGMA' });
  const augC = await confirm({ dueDate: '2026-08-15', ledger: 'link', entryId: aug.id, settledAmount: 29100, settledCurrency: 'KRW' });
  expect(augC.json.data!.ledger).toMatchObject({ status: 'linked', entryId: aug.id });
  expect(await get(aug.id)).toMatchObject({ settledAmount: 29100, settledCurrency: 'KRW' });
  expect(await cal('2026-08')).toMatchObject({ paid: { total: 29100, settledCount: 1 } });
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
      await settledScenario(h);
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
      await settledScenario(h);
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
      await settledScenario(h);
      const v = await db.query<{ v: string }>("SELECT current_setting('server_version') AS v");
      console.log(`[payment-flow] 실제 PostgreSQL ${v[0]?.v} 에서 통과`);
    } finally {
      await h.close();
      await db.disconnect();
      await admin.query(`DROP DATABASE IF EXISTS ${name}`);
      await admin.disconnect();
    }
  }, 120_000);
});
