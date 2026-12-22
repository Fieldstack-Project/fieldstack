import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { DbProvider } from '@fieldstack/core' with { 'resolution-mode': 'import' };

import { SecretBox } from '../integrations/secret-box';
import { createTestPg, pgliteProvider } from '../test-support/pglite-db';
import { MARKER_FILE, StorageUnavailableError } from './drivers';
import { StorageMoveService, type MoveFaultHook } from './move';
import { StorageService } from './service';

// ── 파일 저장소 (단계 11) ──────────────────────────────────────
// 같은 시나리오를 SQLite와 PostgreSQL(PGlite)에서 돌린다.
//   - 기본 저장소를 바꿔도 옛 파일은 원래 저장소에서 열린다. 6단계 키('uploads/…')는 local로 본다.
//   - NAS 폴더를 없애거나 이름을 바꾸면(끊김) 그 저장소 작업만 실패하고, 이유가 저장소별로 남고, 고치면 다시 된다.
//   - S3 접근 키는 암호문으로만 저장되고 목록·오류에 보이지 않는다.
//   - 옮기기: 미리보기는 아무것도 안 바꿈, 중간 실패 → 전환 전 상태, 다시 실행해도 중복 없음, 원본은 남김.

const CORE_MIGRATIONS = path.join(__dirname, '..', 'migrations', 'core');
const FAKE_ACCESS = 'FAKEACCESSKEY0011223344';
const FAKE_SECRET = 'fake-s3-secret-key-zzzz-9876543210';

let tmp: string;
const dbs: { name: string; db: DbProvider; close: () => Promise<void> }[] = [];

beforeAll(async () => {
  const { FileMigrationRunner, SqliteProvider } = await import('@fieldstack/core');
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-storage-'));
  const sqlite = new SqliteProvider({ connectionString: path.join(tmp, 'sqlite.db') });
  await sqlite.connect();
  const pg = await createTestPg();
  const pgDb = pgliteProvider(pg);
  await pgDb.connect();
  dbs.push({ name: 'sqlite', db: sqlite, close: () => sqlite.disconnect() });
  dbs.push({ name: 'postgres', db: pgDb, close: async () => { await pgDb.disconnect(); await pg.close(); } });
  for (const b of dbs) await new FileMigrationRunner(b.db, 'core', CORE_MIGRATIONS).run();
}, 60_000);

afterAll(async () => {
  for (const b of dbs) await b.close().catch(() => undefined);
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** 메모리 안 가짜 S3 (서명은 sigv4.test.ts·MinIO로 따로 확인) — down이면 연결 거부처럼 */
function fakeS3() {
  const objects = new Map<string, Buffer>();
  const seen: string[] = [];
  const state = { down: false };
  const impl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    seen.push(JSON.stringify({ url: url.toString(), headers: init?.headers }));
    if (state.down) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    const method = init?.method ?? 'GET';
    const key = decodeURIComponent(url.pathname);
    if (method === 'PUT') {
      objects.set(key, Buffer.from(init!.body as Uint8Array));
      return new Response(null, { status: 200 });
    }
    const obj = objects.get(key);
    if (method === 'DELETE') {
      objects.delete(key);
      return new Response(null, { status: 204 });
    }
    if (!obj) return new Response('<Error><Code>NoSuchKey</Code><Message>nope</Message></Error>', { status: 404 });
    if (method === 'HEAD') return new Response(null, { status: 200, headers: { 'content-length': String(obj.length) } });
    return new Response(new Uint8Array(obj), { status: 200 });
  };
  return { impl, objects, state, seen };
}

interface Ctx {
  root: string;
  storage: StorageService;
  moves: (fault?: MoveFaultHook) => StorageMoveService;
  refs: string[];
  s3: ReturnType<typeof fakeS3>;
}

async function context(db: DbProvider, name: string): Promise<Ctx> {
  const root = path.join(tmp, name);
  fs.mkdirSync(root, { recursive: true });
  const s3 = fakeS3();
  const storage = new StorageService(db, new SecretBox({ env: {}, keyFile: path.join(root, 'secret.key') }), {
    localRoot: path.join(root, 'uploads'),
    timeoutMs: 3000,
    fetchImpl: s3.impl,
  });
  await storage.init();
  const refs: string[] = [];
  storage.registerKind({ module: 'ledger', kind: 'receipt', label: '영수증', folder: 'receipts', listRefs: async () => [...refs] });
  storage.registerKind({ module: 'media', kind: 'poster', label: '포스터' });
  return { root, storage, refs, s3, moves: (fault) => new StorageMoveService(db, storage, fault ? { fault } : {}) };
}

async function expectUnavailable(p: Promise<unknown>, code?: string): Promise<StorageUnavailableError> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(StorageUnavailableError);
    if (code) expect((err as StorageUnavailableError).code).toBe(code);
    return err as StorageUnavailableError;
  }
  throw new Error('실패해야 하는데 성공함');
}

function filesUnder(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out.push(path.relative(dir, p).replace(/\\/g, '/'));
    }
  };
  walk(dir);
  return out.sort();
}

async function scenario(db: DbProvider, name: string) {
  const c = await context(db, name);
  const { storage } = c;
  const out: Record<string, unknown> = {};

  // 처음: local 하나, 기본
  const first = await storage.listBackends();
  out.initial = first.map((b) => ({ id: b.id, kind: b.kind, isDefault: b.isDefault, builtin: b.builtin }));

  // 6단계 키 영수증 (표에 없음) → local로 열림
  fs.mkdirSync(path.join(c.root, 'uploads', 'ledger', 'receipts'), { recursive: true });
  fs.writeFileSync(path.join(c.root, 'uploads', 'ledger', 'receipts', 'old-entry.jpg'), 'old-receipt');
  c.refs.push('uploads/ledger/receipts/old-entry.jpg');
  out.oldRead = (await storage.read('uploads/ledger/receipts/old-entry.jpg')).data.toString();
  out.oldLocation = await storage.locate('uploads/ledger/receipts/old-entry.jpg');

  // 새 파일 → 기본(local)
  const a = await storage.put('ledger', 'receipt', { data: Buffer.from('receipt-A'), originalName: 'a.PNG' });
  c.refs.push(a.ref);
  out.a = { backend: a.backendId, keyShape: a.key.replace(/[0-9a-f-]{36}/, '<uuid>'), refShape: a.ref.replace(/[0-9a-f-]{36}/, '<uuid>') };

  // NAS 추가: 폴더가 없으면 실패(만들지 않음)
  const nasPath = path.join(c.root, 'nas-share');
  const nasId = await storage.createBackend('nas', { name: '집 NAS', nas: { path: nasPath } });
  const noFolder = await storage.testBackend(nasId, { initialize: true });
  out.nasNoFolder = { ok: noFolder.ok, code: noFolder.code, created: fs.existsSync(nasPath) };
  fs.mkdirSync(nasPath);
  const init = await storage.testBackend(nasId, { initialize: true });
  out.nasInit = { ok: init.ok, marker: fs.existsSync(path.join(nasPath, MARKER_FILE)), steps: init.steps.map((s) => s.step) };

  // 겹치는 경로는 거부
  out.overlap = await storage.createBackend('nas', { name: '겹침', nas: { path: path.join(c.root, 'uploads', 'x') } }).then(() => 'ok', (e: Error) => e.message.includes('겹칩니다'));

  // 기본값을 NAS로 → 새 파일은 NAS, 옛 파일은 원래 저장소(local)에서 열림
  await storage.setRule('*', nasId);
  const b = await storage.put('ledger', 'receipt', { data: Buffer.from('receipt-B'), originalName: 'b.jpg' });
  c.refs.push(b.ref);
  out.b = { backend: b.backendId === nasId };
  out.aStill = { data: (await storage.read(a.ref)).data.toString(), backend: (await storage.locate(a.ref))!.backendId };
  out.oldStill = (await storage.read('uploads/ledger/receipts/old-entry.jpg')).data.toString();
  out.nasFiles = filesUnder(nasPath).filter((f) => !f.startsWith('.')).map((f) => f.replace(/[0-9a-f-]{36}/, '<uuid>'));

  // 모듈·파일 종류별 덮어쓰기: media:poster는 local, media 전체는 NAS(기본) — 가장 좁은 규칙이 이김
  await storage.setRule('media:poster', 'local');
  out.target = {
    poster: (await storage.targetFor('media', 'poster')).backendId,
    receipt: (await storage.targetFor('ledger', 'receipt')).backendId === nasId,
  };
  await storage.setRule('ledger', 'local');
  out.targetModule = (await storage.targetFor('ledger', 'receipt')).backendId;
  await storage.setRule('ledger', null);

  // NAS 끊김: 폴더 이름 바꾸기 → 그 저장소 작업만 실패, local 파일은 열림
  const moved = `${nasPath}-renamed`;
  fs.renameSync(nasPath, moved);
  const putErr = await expectUnavailable(storage.put('ledger', 'receipt', { data: Buffer.from('C'), originalName: 'c.jpg' }), 'STORAGE_PATH_MISSING');
  out.putErr = { backendName: putErr.backendName, backendId: putErr.backendId === nasId };
  await expectUnavailable(storage.read(b.ref), 'STORAGE_PATH_MISSING');
  out.duringOutage = {
    a: (await storage.read(a.ref)).data.toString(),
    old: (await storage.read('uploads/ledger/receipts/old-entry.jpg')).data.toString(),
    registryRows: (await db.query<{ n: unknown }>('SELECT COUNT(*) AS n FROM storage_files')).map((r) => Number(r.n))[0],
  };
  const listDown = await storage.listBackends();
  out.statusDown = listDown.map((x) => ({ id: x.id === nasId ? 'nas' : x.id, state: x.state, hasReason: Boolean(x.lastError?.includes('STORAGE_PATH_MISSING')) }));
  // 빈 마운트 지점(폴더는 있는데 표시 파일 없음) → 쓰지 않음
  fs.mkdirSync(nasPath);
  await expectUnavailable(storage.put('ledger', 'receipt', { data: Buffer.from('C'), originalName: 'c.jpg' }), 'STORAGE_MARKER_MISSING');
  out.emptyMountWritten = filesUnder(nasPath);
  fs.rmdirSync(nasPath);
  // 다시 연결 → 재시도 성공, 상태 정상
  fs.renameSync(moved, nasPath);
  const c2 = await storage.put('ledger', 'receipt', { data: Buffer.from('receipt-C'), originalName: 'c.jpg' });
  c.refs.push(c2.ref);
  out.retry = { backend: c2.backendId === nasId, read: (await storage.read(b.ref)).data.toString() };
  out.statusUp = (await storage.listBackends()).find((x) => x.id === nasId)!.state;

  // S3 (가짜): 키는 암호문으로만, 목록·오류에 없음
  const s3Id = await storage.createBackend('s3', {
    name: '시험 S3',
    s3: { endpoint: 'http://127.0.0.1:9', bucket: 'fs-test', region: 'us-east-1', pathStyle: true, prefix: 'fieldstack' },
    credentials: { accessKeyId: FAKE_ACCESS, secretAccessKey: FAKE_SECRET },
  });
  const row = (await db.query<{ secret_ciphertext: string; secret_hint: string; config: string }>('SELECT secret_ciphertext, secret_hint, config FROM storage_backends WHERE id = $1', [s3Id]))[0]!;
  out.s3Stored = {
    cipherHasSecret: row.secret_ciphertext.includes(FAKE_SECRET) || row.secret_ciphertext.includes(FAKE_ACCESS),
    configHasSecret: row.config.includes(FAKE_SECRET) || row.config.includes(FAKE_ACCESS),
    hint: row.secret_hint,
  };
  out.s3Test = (await storage.testBackend(s3Id)).ok;
  await storage.setRule('ledger:receipt', s3Id);
  const d = await storage.put('ledger', 'receipt', { data: Buffer.from('receipt-D'), originalName: 'd.pdf' });
  c.refs.push(d.ref);
  out.s3Objects = [...c.s3.objects.keys()].filter((k) => !k.includes('.fieldstack-check')).map((k) => k.replace(/[0-9a-f-]{36}/, '<uuid>'));
  out.s3Signed = c.s3.seen.every((s) => s.includes('AWS4-HMAC-SHA256') && !s.includes(FAKE_SECRET));
  c.s3.state.down = true;
  const s3Err = await expectUnavailable(storage.read(d.ref), 'STORAGE_NETWORK');
  out.s3DownOthersOk = { a: (await storage.read(a.ref)).data.toString(), b: (await storage.read(b.ref)).data.toString() };
  c.s3.state.down = false;
  out.s3Read = (await storage.read(d.ref)).data.toString();
  const listing = JSON.stringify(await storage.listBackends());
  out.noSecretInList = !listing.includes(FAKE_SECRET) && !listing.includes(FAKE_ACCESS) && !s3Err.message.includes(FAKE_SECRET);
  await storage.setRule('ledger:receipt', null);

  // 지우기: 쓰는 저장소는 못 지움
  out.deleteInUse = await storage.deleteBackend(nasId).then(() => 'deleted', (e: Error & { code?: string }) => e.code);
  out.deleteLocal = await storage.deleteBackend('local').then(() => 'deleted', (e: Error & { code?: string }) => e.code);

  // 파일 지우기: NAS가 끊기면 실패하고 기록은 남음
  fs.renameSync(nasPath, moved);
  await expectUnavailable(storage.remove(c2.ref));
  out.removeKept = Boolean(await storage.locate(c2.ref));
  fs.renameSync(moved, nasPath);
  out.removeOk = await storage.remove(c2.ref);
  c.refs.splice(c.refs.indexOf(c2.ref), 1);

  return { out, c, nasId, refs: { a: a.ref, b: b.ref, d: d.ref } };
}

const results: Record<string, Awaited<ReturnType<typeof scenario>>> = {};

describe('파일 저장소', () => {
  it('SQLite와 PostgreSQL에서 같은 결과', async () => {
    for (const b of dbs) results[b.name] = await scenario(b.db, b.name);
    expect(results['sqlite']!.out).toEqual(results['postgres']!.out);
  }, 60_000);

  it('기본값·덮어쓰기·옛 파일 위치', () => {
    const o = results['sqlite']!.out;
    expect(o.initial).toEqual([{ id: 'local', kind: 'local', isDefault: true, builtin: true }]);
    expect(o.oldRead).toBe('old-receipt');
    expect(o.oldLocation).toMatchObject({ backendId: 'local', key: 'ledger/receipts/old-entry.jpg', registered: false });
    expect(o.a).toEqual({ backend: 'local', keyShape: 'ledger/receipts/<uuid>.png', refShape: 'file:<uuid>' });
    expect(o.b).toEqual({ backend: true });
    expect(o.aStill).toEqual({ data: 'receipt-A', backend: 'local' });
    expect(o.oldStill).toBe('old-receipt');
    expect(o.nasFiles).toEqual(['ledger/receipts/<uuid>.jpg']);
    expect(o.target).toEqual({ poster: 'local', receipt: true });
    expect(o.targetModule).toBe('local');
    expect(o.overlap).toBe(true);
  });

  it('NAS: 폴더를 만들지 않고, 끊기면 그 저장소 작업만 실패하고, 다시 연결하면 재시도가 된다', () => {
    const o = results['sqlite']!.out;
    expect(o.nasNoFolder).toEqual({ ok: false, code: 'STORAGE_PATH_MISSING', created: false });
    expect(o.nasInit).toMatchObject({ ok: true, marker: true });
    expect(o.putErr).toEqual({ backendName: '집 NAS', backendId: true });
    expect(o.duringOutage).toEqual({ a: 'receipt-A', old: 'old-receipt', registryRows: 2 });
    expect(o.statusDown).toEqual([
      { id: 'local', state: 'ok', hasReason: false },
      { id: 'nas', state: 'error', hasReason: true },
    ]);
    expect(o.emptyMountWritten).toEqual([]);
    expect(o.retry).toEqual({ backend: true, read: 'receipt-B' });
    expect(o.statusUp).toBe('ok');
    expect(o.removeKept).toBe(true);
    expect(o.removeOk).toBe(true);
  });

  it('S3: 서명 요청, 끊기면 그 저장소만 실패, 키는 보이지 않음', () => {
    const o = results['sqlite']!.out;
    expect(o.s3Stored).toEqual({ cipherHasSecret: false, configHasSecret: false, hint: '••••3344' });
    expect(o.s3Test).toBe(true);
    expect(o.s3Objects).toEqual(['/fs-test/fieldstack/ledger/receipts/<uuid>.pdf']);
    expect(o.s3Signed).toBe(true);
    expect(o.s3DownOthersOk).toEqual({ a: 'receipt-A', b: 'receipt-B' });
    expect(o.s3Read).toBe('receipt-D');
    expect(o.noSecretInList).toBe(true);
    expect(o.deleteInUse).toBe('STORAGE_IN_USE');
    expect(o.deleteLocal).toBe('STORAGE_INVALID');
  });
});

// ── 옮기기 작업 ────────────────────────────────────────────────

async function moveScenario(db: DbProvider, name: string) {
  const { c, nasId, refs } = results[name]!;
  const { storage } = c;
  const out: Record<string, unknown> = {};
  const nasPath = path.join(c.root, 'nas-share');
  const localDir = path.join(c.root, 'uploads');
  const registry = async () =>
    (await db.query<{ ref: string; backend_id: string }>('SELECT ref, backend_id FROM storage_files ORDER BY ref')).map((r) => `${r.ref.startsWith('file:') ? 'file' : r.ref}@${r.backend_id === nasId ? 'nas' : r.backend_id.replace(/^s3-.*/, 's3')}`).sort();
  const nasFiles = () => filesUnder(nasPath).filter((f) => !f.startsWith('.')).length;

  // local → NAS 미리보기: 표의 a + 표에 없는 6단계 영수증
  const before = { registry: await registry(), nas: nasFiles(), local: filesUnder(localDir).length };
  const preview = await c.moves().preview({ from: 'local', to: nasId });
  out.preview = { total: preview.total, toMove: preview.toMove, canRun: preview.canRun, bytes: preview.bytes };
  out.previewChangedNothing = JSON.stringify(before) === JSON.stringify({ registry: await registry(), nas: nasFiles(), local: filesUnder(localDir).length });

  // 검증 단계 실패 → 실패, 복사본 지움, 전환 없음
  const m1 = c.moves(async (phase) => {
    if (phase === 'verify') throw new Error('일부러 검증 실패');
  });
  const j1 = await m1.start({ from: 'local', to: nasId });
  await m1.idle();
  const job1 = (await m1.get(j1))!;
  out.failVerify = { status: job1.status, hasNote: Boolean(job1.error?.includes('전환 전에 멈췄습니다')), registrySame: JSON.stringify(await registry()) === JSON.stringify(before.registry), nasAdded: nasFiles() - before.nas };

  // 복사 도중 NAS 끊김 → 실패, 전환 없음, 파일은 local에서 열림
  const m2 = c.moves(async (phase, i) => {
    if (phase === 'copy' && i === 1) fs.renameSync(nasPath, `${nasPath}-off`);
  });
  const j2 = await m2.start({ from: 'local', to: nasId });
  await m2.idle();
  const job2 = (await m2.get(j2))!;
  fs.renameSync(`${nasPath}-off`, nasPath);
  out.failOutage = {
    status: job2.status,
    reason: Boolean(job2.error?.includes('폴더를 찾을 수 없습니다')),
    registrySame: JSON.stringify(await registry()) === JSON.stringify(before.registry),
    aReadable: (await storage.read(refs.a)).data.toString(),
    // 끊긴 사이 만든 복사본 1개는 못 지워 남을 수 있다 → 다시 실행하면 같은 파일로 보고 이어서 함
    leftover: nasFiles() - before.nas,
  };

  // 전환 트랜잭션 도중 실패 → 되돌림
  const m3 = c.moves(async (phase, i) => {
    if (phase === 'switch' && i === 1) throw new Error('일부러 전환 실패');
  });
  const j3 = await m3.start({ from: 'local', to: nasId });
  await m3.idle();
  out.failSwitch = { status: (await m3.get(j3))!.status, registrySame: JSON.stringify(await registry()) === JSON.stringify(before.registry) };

  // 다시 실행 → 성공, 중복 없음
  const m4 = c.moves();
  const j4 = await m4.start({ from: 'local', to: nasId });
  await m4.idle();
  const job4 = (await m4.get(j4))!;
  out.success = {
    status: job4.status,
    switched: job4.result?.switched.length,
    sourceCleanup: job4.sourceCleanup,
    registry: await registry(),
    nasAdded: nasFiles() - before.nas,
    localKept: fs.existsSync(path.join(localDir, 'ledger', 'receipts', 'old-entry.jpg')),
    aNow: { data: (await storage.read(refs.a)).data.toString(), backend: (await storage.locate(refs.a))!.backendId === nasId },
    oldNow: (await storage.read('uploads/ledger/receipts/old-entry.jpg')).data.toString(),
  };

  // 또 실행: 옮길 것 없음, 늘지 않음
  const again = await c.moves().preview({ from: 'local', to: nasId });
  const m5 = c.moves();
  const j5 = await m5.start({ from: 'local', to: nasId });
  await m5.idle();
  out.rerun = { previewTotal: again.total, status: (await m5.get(j5))!.status, registry: await registry(), nasAdded: nasFiles() - before.nas };

  // 충돌: 받을 쪽 같은 키에 다른 내용 → 덮어쓰지 않고 멈춤
  const e = await storage.put('media', 'poster', { data: Buffer.from('poster-1'), originalName: 'p.webp' });
  const conflictFile = path.join(nasPath, ...e.key.split('/'));
  fs.mkdirSync(path.dirname(conflictFile), { recursive: true });
  fs.writeFileSync(conflictFile, 'different');
  const m6 = c.moves();
  const j6 = await m6.start({ from: 'local', to: nasId, module: 'media' });
  await m6.idle();
  const job6 = (await m6.get(j6))!;
  out.conflict = { status: job6.status, kept: fs.readFileSync(conflictFile, 'utf-8'), backend: (await storage.locate(e.ref))!.backendId };
  fs.rmSync(conflictFile);

  // 원본 지우기 (확인 후 따로): 미리보기 → 실제
  const dry = await m4.cleanupSource(j4, { dryRun: true });
  const localBefore = filesUnder(localDir).length;
  const done = await m4.cleanupSource(j4);
  out.cleanup = {
    dry: { deletable: dry.deletable, kept: dry.kept },
    dryKeptFiles: localBefore,
    done: { deleted: done.deleted, kept: done.kept, errors: done.errors.length },
    oldLocalGone: !fs.existsSync(path.join(localDir, 'ledger', 'receipts', 'old-entry.jpg')),
    readsFromNas: (await storage.read('uploads/ledger/receipts/old-entry.jpg')).data.toString(),
    state: (await m4.get(j4))!.sourceCleanup,
  };
  return out;
}

describe('파일 옮기기 작업', () => {
  const moveResults: Record<string, Record<string, unknown>> = {};

  it('SQLite와 PostgreSQL에서 같은 결과', async () => {
    for (const b of dbs) moveResults[b.name] = await moveScenario(b.db, b.name);
    expect(moveResults['sqlite']).toEqual(moveResults['postgres']);
  }, 60_000);

  it('미리보기 → 실패는 전환 전 상태 → 다시 실행 성공, 중복 없음, 원본은 남기고 따로 지움', () => {
    const o = moveResults['sqlite']!;
    expect(o.preview).toEqual({ total: 2, toMove: 2, canRun: true, bytes: 'old-receipt'.length + 'receipt-A'.length });
    expect(o.previewChangedNothing).toBe(true);
    expect(o.failVerify).toEqual({ status: 'failed', hasNote: true, registrySame: true, nasAdded: 0 });
    expect(o.failOutage).toMatchObject({ status: 'failed', reason: true, registrySame: true, aReadable: 'receipt-A' });
    expect(o.failSwitch).toEqual({ status: 'failed', registrySame: true });
    expect(o.success).toMatchObject({ status: 'done', switched: 2, sourceCleanup: 'kept', nasAdded: 2, localKept: true, aNow: { data: 'receipt-A', backend: true }, oldNow: 'old-receipt' });
    expect((o.success as { registry: string[] }).registry).toContain('uploads/ledger/receipts/old-entry.jpg@nas');
    expect(o.rerun).toEqual({ previewTotal: 0, status: 'done', registry: (o.success as { registry: string[] }).registry, nasAdded: 2 });
    expect(o.conflict).toEqual({ status: 'failed', kept: 'different', backend: 'local' });
    expect(o.cleanup).toMatchObject({ dry: { deletable: 2, kept: 0 }, done: { deleted: 2, kept: 0, errors: 0 }, oldLocalGone: true, readsFromNas: 'old-receipt', state: 'deleted' });
  });
});
