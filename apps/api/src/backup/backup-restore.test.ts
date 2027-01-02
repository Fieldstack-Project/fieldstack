import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import type { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { DbProvider } from '@fieldstack/core' with { 'resolution-mode': 'import' };

import { resolveDataPaths, type DataPaths } from '../config/data-paths';
import { resolveJwtSecrets } from '../config/jwt-secrets';
import { loadSettings } from '../config/settings';
import { SecretBox } from '../integrations/secret-box';
import { Scheduler } from '../plugins/scheduler/index';
import { MARKER_FILE } from '../storage/drivers';
import { StorageService } from '../storage/service';
import { listenLocal } from '../test-support/listen';
import { createTestPg, pgliteProvider } from '../test-support/pglite-db';
import { readAppVersion } from '../version';
import { BackupManager } from './manager';
import { applyRestore, inspectArchive, planRestore, RestoreError, versionNote, type AttachmentMode, type RestoreTarget } from './restore';
import { BackupError, createBackup, listBackups, readHistory, writeBackupSettings, defaultBackupSettings, type BackupContext } from './service';

// ── 백업·복원 (단계 12) ──────────────────────────────────────────
// 같은 시나리오를 SQLite와 PostgreSQL(PGlite)에서 돌린다.
//   - 백업 → 새 데이터 폴더·새 DB에 복원 → 거래 금액·구독·첨부(로컬·NAS·S3) 내용이 원본과 같다.
//       (가) NAS·S3가 없는 새 환경: 자동으로 로컬에 되살리고 기록을 로컬로 바꿈
//       (나) NAS·S3 내용이 사라진 환경: secret.key를 따로 옮겨 원래 저장소에 다시 씀
//   - 미리보기는 아무것도 바꾸지 않고, DB 종류가 다르거나·프로그램이 오래됐거나·내용 다른 파일이 있거나·묶음이 깨지면 막는다.
//   - 복원이 중간에 실패하면 기존 DB·파일은 그대로, 이번에 쓴 첨부는 지운다.
//   - 백업 실패(공간 없음·쓰기 금지·저장소 끊김): 반쪽 파일을 남기지 않고, 이전 정상 백업을 지우지 않는다. 보관 정리는 성공한 백업만 센다.

const REPO = path.resolve(__dirname, '..', '..', '..', '..');
const DIRS = { coreDir: path.join(__dirname, '..', 'migrations', 'core'), modulesDir: path.join(REPO, 'modules') };
const MODULES = ['ledger', 'subscription', 'media'] as const;
const FAKE_ACCESS = 'FAKEACCESSKEY0055667788';
const FAKE_SECRET = 'fake-s3-secret-for-backup-test-000111';

type Provider = 'sqlite' | 'postgres';

let tmp: string;

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-backup-'));
});

afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

// ── 가짜 S3 (127.0.0.1 HTTP — 복원은 저장된 설정으로 드라이버를 새로 만들어서 진짜 HTTP가 필요) ──

interface FakeS3 {
  endpoint: string;
  objects: Map<string, Buffer>;
  state: { down: boolean };
  close(): Promise<void>;
}

async function startFakeS3(): Promise<FakeS3> {
  const objects = new Map<string, Buffer>();
  const state = { down: false };
  const server = http.createServer((req, res) => {
    if (state.down) {
      req.socket.destroy();
      return;
    }
    // Node의 fetch는 HEAD 요청에 늘 "Connection: close"를 붙인다. 그대로 따르면 이 서버가 답하자마자 연결을 닫는데,
    // Windows에서는 답을 다 읽기 전에 RST가 먼저 닿아 ECONNRESET이 난다 (바쁠수록 잦음). 닫는 것은 요청한 쪽에 맡긴다.
    res.setHeader('Connection', 'keep-alive');
    const key = decodeURIComponent((req.url ?? '/').split('?')[0]!);
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const obj = objects.get(key);
      if (req.method === 'PUT') {
        objects.set(key, Buffer.concat(chunks));
        res.writeHead(200).end();
      } else if (req.method === 'GET') {
        if (!obj) res.writeHead(404, { 'Content-Type': 'application/xml' }).end('<Error><Code>NoSuchKey</Code></Error>');
        else res.writeHead(200, { 'Content-Length': String(obj.length) }).end(obj);
      } else if (req.method === 'HEAD') {
        if (!obj) res.writeHead(404).end();
        else res.writeHead(200, { 'Content-Length': String(obj.length) }).end();
      } else if (req.method === 'DELETE') {
        objects.delete(key);
        res.writeHead(204).end();
      } else {
        res.writeHead(405).end();
      }
    });
  });
  await listenLocal(server);
  const port = (server.address() as { port: number }).port;
  return {
    endpoint: `http://127.0.0.1:${port}`,
    objects,
    state,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

// ── 환경 (데이터 폴더 + DB) ─────────────────────────────────────

interface Env {
  name: string;
  provider: Provider;
  paths: DataPaths;
  pg: PGlite | null;
  open(): Promise<DbProvider>;
  target(opts?: { dirs?: typeof DIRS; providerSource?: 'env' | 'default' | 'file' }): RestoreTarget;
  close(): Promise<void>;
}

let envCount = 0;

async function makeEnv(provider: Provider): Promise<Env> {
  const name = `${provider}-${++envCount}`;
  const root = path.join(tmp, name, 'data');
  fs.mkdirSync(root, { recursive: true });
  const paths = resolveDataPaths({ env: { FIELDSTACK_DATA_DIR: root }, cwd: root, projectRoot: path.join(tmp, name, 'app') });
  const pg = provider === 'postgres' ? await createTestPg() : null;
  const open = async (): Promise<DbProvider> => {
    if (pg) {
      const p = pgliteProvider(pg);
      await p.connect();
      return p;
    }
    const { SqliteProvider } = await import('@fieldstack/core');
    fs.mkdirSync(path.dirname(paths.defaultSqliteFile), { recursive: true });
    const db = new SqliteProvider({ connectionString: paths.defaultSqliteFile });
    await db.connect();
    return db;
  };
  return {
    name,
    provider,
    paths,
    pg,
    open,
    target: (opts = {}) => ({
      paths,
      provider,
      providerSource: opts.providerSource ?? 'env',
      sqlitePath: paths.defaultSqliteFile,
      databaseUrlSet: provider === 'postgres',
      env: {},
      dirs: opts.dirs ?? DIRS,
      installed: fs.existsSync(paths.lockFile),
      timeoutMs: 2000,
      connect: async () => open(),
    }),
    close: async () => {
      if (pg) await pg.close().catch(() => undefined);
    },
  };
}

async function migrate(db: DbProvider): Promise<void> {
  const { FileMigrationRunner } = await import('@fieldstack/core');
  await new FileMigrationRunner(db, 'core', DIRS.coreDir).run();
  for (const m of MODULES) await new FileMigrationRunner(db, m, path.join(DIRS.modulesDir, m, 'backend', 'migrations')).run();
}

interface Source {
  env: Env;
  db: DbProvider;
  box: SecretBox;
  storage: StorageService;
  nasDir: string;
  s3: FakeS3;
  /** ref → 원래 내용 */
  files: Map<string, Buffer>;
  backupDir: string;
}

const LEDGER = [
  { amount: '12500.00', type: 'expense', description: '점심', receipt: 'local' },
  { amount: '3200000.00', type: 'income', description: '월급', receipt: null },
  { amount: '45000.50', type: 'expense', description: '주유', receipt: 'nas' },
  { amount: '89000.00', type: 'expense', description: '장보기', receipt: 's3' },
  { amount: '7700.25', type: 'expense', description: '커피 영수증 (로컬 두 번째)', receipt: 'local' },
] as const;

const SUBS = [
  { name: '스트리밍', amount: '13900.00', cycle: 'monthly', day: 5, active: true },
  { name: '클라우드 저장', amount: '119000.00', cycle: 'yearly', day: 20, active: true },
  { name: '해지한 잡지', amount: '9900.00', cycle: 'monthly', day: 1, active: false },
] as const;

async function makeSource(provider: Provider): Promise<Source> {
  const env = await makeEnv(provider);
  const db = await env.open();
  await migrate(db);
  fs.writeFileSync(env.paths.lockFile, JSON.stringify({ installedAt: new Date().toISOString() }));
  fs.writeFileSync(env.paths.configFile, JSON.stringify({ db: { provider, url: provider === 'postgres' ? 'postgres://fs:fake-db-password@127.0.0.1:5432/fs' : undefined } }));
  const box = new SecretBox({ env: {}, keyFile: env.paths.secretKeyFile });
  const storage = new StorageService(db, box, { localRoot: env.paths.uploadsDir, timeoutMs: 2000 });
  await storage.init();

  const nasDir = path.join(tmp, env.name, 'nas');
  fs.mkdirSync(nasDir, { recursive: true });
  const nasId = await storage.createBackend('nas', { name: '집 NAS', nas: { path: nasDir } });
  expect((await storage.testBackend(nasId, { initialize: true })).ok).toBe(true);
  const s3 = await startFakeS3();
  const s3Id = await storage.createBackend('s3', {
    name: '오브젝트 저장소',
    s3: { endpoint: s3.endpoint, region: 'us-east-1', bucket: 'fs-backup', pathStyle: true, prefix: 'fs/' },
    credentials: { accessKeyId: FAKE_ACCESS, secretAccessKey: FAKE_SECRET },
  });
  expect(fs.existsSync(env.paths.secretKeyFile)).toBe(true); // S3 키를 저장하면서 secret.key가 생김

  const userId = crypto.randomUUID();
  await db.query('INSERT INTO users (id, email, password_hash) VALUES ($1, $2, $3)', [userId, 'owner@example.test', 'fake-hash']);
  await db.query('INSERT INTO passkeys (user_id, credential_id, public_key, counter, name, rp_id, device_type) VALUES ($1, $2, $3, $4, $5, $6, $7)', [
    userId, 'fake-credential', 'fake-public-key', 7, '거실 노트북', 'fieldstack.example.test', 'singleDevice',
  ]);
  await db.query('INSERT INTO oidc_identities (user_id, issuer, subject, email) VALUES ($1, $2, $3, $4)', [
    userId, 'https://sso.example.test', 'fake-subject', 'owner@example.test',
  ]);

  const files = new Map<string, Buffer>();
  const putOn = async (where: 'local' | 'nas' | 's3', i: number): Promise<string> => {
    const backend = where === 'local' ? 'local' : where === 'nas' ? nasId : s3Id;
    await storage.setRule('ledger:receipt', backend);
    const data = crypto.randomBytes(2000 + i * 1500);
    const { ref } = await storage.put('ledger', 'receipt', { data, originalName: `receipt-${i}.jpg`, contentType: 'image/jpeg' });
    files.set(ref, data);
    return ref;
  };
  for (const [i, e] of LEDGER.entries()) {
    const ref = e.receipt ? await putOn(e.receipt, i) : null;
    await db.query(
      'INSERT INTO ledger_entries (id, user_id, date, amount, type, description, receipt_path) VALUES ($1, $2, $3, $4, $5, $6, $7)',
      [crypto.randomUUID(), userId, `2026-12-${String(i + 1).padStart(2, '0')}`, e.amount, e.type, e.description, ref],
    );
  }
  await storage.setRule('ledger:receipt', null);
  for (const s of SUBS) {
    await db.query(
      'INSERT INTO subscription_services (id, user_id, service_name, current_amount, billing_cycle, billing_day, next_payment_date, is_active) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
      [crypto.randomUUID(), userId, s.name, s.amount, s.cycle, s.day, '2027-01-05', s.active],
    );
  }
  // 미디어 기록 (단계 15): 재시청 회차·후속작 대기·후기·소장, 포스터는 NAS 저장소
  await storage.setRule('media:poster', nasId);
  await addMedia(db, storage, userId, files);
  await storage.setRule('media:poster', null);
  // 예전(6단계) 키 'uploads/…' — 표에 기록이 없는 로컬 파일도 백업에 들어가야 한다
  const legacy = Buffer.from('legacy receipt bytes');
  fs.mkdirSync(path.join(env.paths.uploadsDir, 'ledger', 'receipts'), { recursive: true });
  fs.writeFileSync(path.join(env.paths.uploadsDir, 'ledger', 'receipts', 'legacy-1.png'), legacy);
  files.set('uploads/ledger/receipts/legacy-1.png', legacy);

  return { env, db, box, storage, nasDir, s3, files, backupDir: path.join(env.paths.root, 'backups', 'app') };
}

/** 미디어 기록 시험 데이터 — 모듈 서비스로 만든다 (모듈은 워크스페이스 밖이라 경로로 불러옴) */
async function addMedia(db: DbProvider, storage: StorageService, userId: string, files: Map<string, Buffer>): Promise<void> {
  // 모듈 파일은 api 형 검사 범위 밖이라 쓰는 부분만 모양을 적는다
  type Entry = { id: string };
  interface MediaSvc {
    createWork(userId: string, input: unknown): Promise<{ id: string; entries: Entry[] }>;
    nextEpisode(userId: string, entryId: string): Promise<unknown>;
    startRewatch(userId: string, entryId: string): Promise<unknown>;
    setStatus(userId: string, entryId: string, status: string): Promise<{ entry: { runs: { id: string }[] } }>;
    updateRun(userId: string, runId: string, input: unknown): Promise<unknown>;
    addReview(userId: string, workId: string, input: unknown): Promise<unknown>;
    addOwned(userId: string, workId: string, input: unknown): Promise<unknown>;
    setPoster(userId: string, workId: string, data: Buffer, name: string): Promise<unknown>;
  }
  const { MediaService } = (await import(path.join(DIRS.modulesDir, 'media', 'backend', 'service.ts'))) as {
    MediaService: new (db: DbProvider, files: StorageService, opts: { todayOf: () => Promise<string> }) => MediaSvc;
  };
  const svc = new MediaService(db, storage, { todayOf: async () => '2026-12-20' });
  const work = await svc.createWork(userId, {
    kind: 'series',
    titleKo: '가짜 애니',
    titleJa: 'ニセアニメ',
    aliases: ['가애'],
    entries: [
      { entryType: 'season', seqNumber: 1, label: '1기', totalEpisodes: 2 },
      { entryType: 'season', seqNumber: 2, label: '2기', totalEpisodes: 2 },
    ],
  });
  const [s1, s2] = work.entries;
  await svc.nextEpisode(userId, s1!.id);
  await svc.nextEpisode(userId, s1!.id); // 완료
  await svc.startRewatch(userId, s1!.id); // 2회차
  await svc.nextEpisode(userId, s1!.id);
  const ended = await svc.setStatus(userId, s2!.id, 'completed');
  await svc.updateRun(userId, ended.entry.runs[0]!.id, { startEpisode: 2 }); // 1화는 건너뜀
  await svc.setStatus(userId, s2!.id, 'waiting_sequel');
  await svc.addReview(userId, work.id, { body: '가짜 후기 — 복원 대조용', memo: '메모' });
  await svc.addOwned(userId, work.id, { itemType: 'paper_book', quantity: 7, owned: true });
  await svc.addOwned(userId, work.id, { itemType: 'goods', quantity: 1, owned: false });
  const { BookService } = (await import(path.join(DIRS.modulesDir, 'media', 'backend', 'books.ts'))) as {
    BookService: new (db: DbProvider, files: StorageService) => { create(userId: string, input: unknown): Promise<{ id: string }>; setCover(userId: string, id: string, data: Buffer, name: string): Promise<unknown>; listCoverRefs(): Promise<string[]> };
  };
  const books = new BookService(db, storage);
  await books.create(userId, { workId: work.id, title: '가짜 애니', bookType: 'manga', totalVolumes: 12, ownedPaper: 3, ownedEbook: 1, originalTitle: 'ニセ漫画', author: '가짜 작가', artist: '가짜 그림', originId: 'Q900' });
  const lone = await books.create(userId, { title: '애니 없는 가짜 책', ownership: 'planned', isOriginal: false });
  const cover = crypto.randomBytes(1500);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(cover);
  await books.setCover(userId, lone.id, cover, 'cover.png');
  files.set((await books.listCoverRefs())[0]!, cover);
  const poster = crypto.randomBytes(3000);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(poster);
  await svc.setPoster(userId, work.id, poster, 'poster.png');
  const ref = (await db.query<{ poster_ref: string }>('SELECT poster_ref FROM media_works WHERE id = $1', [work.id]))[0]!.poster_ref;
  files.set(ref, poster);

  // 밖에서 받아 연결한 정보와 그 포스터 (직접 올린 것과 따로)
  const infoPoster = crypto.randomBytes(2000);
  const { ref: infoRef } = await storage.put('media', 'poster', { data: infoPoster, originalName: 'tmdb-tv-1001.png', contentType: 'image/png' });
  files.set(infoRef, infoPoster);
  await db.query(
    `INSERT INTO media_work_info (id, user_id, work_id, provider, external_kind, external_id, lang, title, original_title, release_date, seasons, episodes, genres, poster_ref, watch, watch_fetched_at, fetched_at, created_at)
     VALUES ($1, $2, $3, 'tmdb', 'tv', '1001', 'ko', '가짜 애니', 'ニセアニメ', '2023-04-08', 2, 24, '["애니메이션"]', $4, $5, '2026-12-24T00:00:00.000Z', $6, $6)`,
    [crypto.randomUUID(), userId, work.id, infoRef, '{"KR":{"link":null,"flatrate":[{"id":901,"name":"가짜플릭스"}],"rent":[],"buy":[]}}', '2026-12-20T00:00:00.000Z'],
  );
  const logo = crypto.randomBytes(500);
  const { ref: logoRef } = await storage.put('media', 'service-logo', { data: logo, originalName: 'tmdb-service-901.png', contentType: 'image/png' });
  files.set(logoRef, logo);
  await db.query('INSERT INTO media_watch_logos (service_id, logo_path, logo_ref, fetched_at) VALUES (901, $1, $2, $3)', ['service901.png', logoRef, '2026-12-20T00:00:00.000Z']);
  // 고른 나라와 시리즈 구성 (받아 둔 포스터까지)
  await db.query("INSERT INTO media_settings (user_id, watch_regions) VALUES ($1, 'JP,KR')", [userId]);
  await db.query("INSERT INTO media_series (work_id, user_id, provider, root, fetched_at) VALUES ($1, $2, 'mal', '5001', $3)", [work.id, userId, '2026-12-20T00:00:00.000Z']);
  const part = crypto.randomBytes(900);
  const { ref: partRef } = await storage.put('media', 'poster', { data: part, originalName: 'mal-5003.png', contentType: 'image/png' });
  files.set(partRef, part);
  await db.query(
    `INSERT INTO media_series_items (id, work_id, user_id, provider, external_id, item_type, relation, title, release_date, episodes, poster_ref, same_as)
     VALUES ($1, $2, $3, 'mal', '5003', 'movie', 'sequel', '가짜 애니 극장판', '2024-07-01', 1, $4, '["tmdb:movie:2001"]')`,
    [crypto.randomUUID(), work.id, userId, partRef],
  );
  // 시청 항목과의 짝(하나는 사용자가 푼 것)과 직접 더한 작품
  await db.query("INSERT INTO media_series_pairs (entry_id, work_id, user_id, item_keys, by_user, episodes) VALUES ($1, $2, $3, '[\"tmdb:season:1001:1\",\"mal:5001\"]', $4, 13)", [work.entries[0]!.id, work.id, userId, false]);
  await db.query("INSERT INTO media_series_pairs (entry_id, work_id, user_id, item_keys, by_user) VALUES ($1, $2, $3, '[]', $4)", [s2!.id, work.id, userId, true]);
  await db.query("INSERT INTO media_series_added (work_id, user_id, provider, external_kind, external_id, added_at) VALUES ($1, $2, 'tmdb', 'movie', '3115', $3)", [work.id, userId, '2026-12-21T00:00:00.000Z']);
}

function ctxOf(src: Source, over: Partial<BackupContext> = {}): BackupContext {
  return {
    db: src.db,
    provider: src.env.provider,
    paths: src.env.paths,
    backupDir: src.backupDir,
    secretBox: src.box,
    storage: src.storage,
    coreMigrationsDir: DIRS.coreDir,
    modulesDir: DIRS.modulesDir,
    env: { JWT_SECRET: 'fake-jwt-secret-not-in-backup' },
    includeSecretKey: false,
    ...over,
  };
}

/** 비교할 내용: 거래(날짜·금액·종류·설명·영수증 ref), 구독, 사용자 */
async function snapshot(db: DbProvider) {
  const ledger = await db.query<{ date: unknown; amount: unknown; type: string; description: string; receipt_path: string | null }>(
    'SELECT date, amount, type, description, receipt_path FROM ledger_entries ORDER BY description',
  );
  const subs = await db.query<{ service_name: string; current_amount: unknown; billing_cycle: string; billing_day: unknown; is_active: unknown }>(
    'SELECT service_name, current_amount, billing_cycle, billing_day, is_active FROM subscription_services ORDER BY service_name',
  );
  const users = await db.query<{ email: string }>('SELECT email FROM users ORDER BY email');
  const passkeys = await db.query<{ email: string; name: string; rp_id: string; public_key: string; counter: unknown }>(
    'SELECT u.email, p.name, p.rp_id, p.public_key, p.counter FROM passkeys p JOIN users u ON u.id = p.user_id ORDER BY p.name',
  );
  const oidc = await db.query<{ email: string; issuer: string; subject: string; password_set: unknown }>(
    'SELECT u.email, o.issuer, o.subject, u.password_set FROM oidc_identities o JOIN users u ON u.id = o.user_id ORDER BY o.subject',
  );
  const media = await db.query<{ title_ko: string; label: string; status: string; run_number: unknown; run_status: string | null; last_episode: unknown; start_episode: unknown; finished_on: string | null }>(
    `SELECT w.title_ko, e.label, e.status, r.run_number, r.status AS run_status, r.last_episode, r.start_episode, r.finished_on
       FROM media_works w JOIN media_entries e ON e.work_id = w.id LEFT JOIN media_watch_runs r ON r.entry_id = e.id
      ORDER BY e.label, r.run_number`,
  );
  const reviews = await db.query<{ body: string; memo: string }>('SELECT body, memo FROM media_reviews ORDER BY body');
  const owned = await db.query<{ item_type: string; quantity: unknown; owned: unknown }>('SELECT item_type, quantity, owned FROM media_owned ORDER BY item_type');
  const books = await db.query<{ title: string; title_ko: string | null; book_type: string | null; is_original: unknown; ownership: string; total_volumes: unknown; owned_volumes: unknown; owned_paper: unknown; cover_ref: string | null; original_title: string | null; author: string | null; artist: string | null; origin_id: string | null }>(
    `SELECT b.title, w.title_ko, b.book_type, b.is_original, b.ownership, b.total_volumes, b.owned_volumes, b.owned_paper, b.cover_ref, b.original_title, b.author, b.artist, b.origin_id
       FROM media_books b LEFT JOIN media_works w ON w.id = b.work_id ORDER BY b.title`,
  );
  const info = await db.query<{ title_ko: string; provider: string; external_id: string; original_title: string; release_date: string; episodes: unknown; genres: string; poster_ref: string; watch: string; watch_fetched_at: unknown; logo_ref: string }>(
    `SELECT w.title_ko, i.provider, i.external_id, i.original_title, i.release_date, i.episodes, i.genres, i.poster_ref, i.watch, i.watch_fetched_at, l.logo_ref
       FROM media_work_info i JOIN media_works w ON w.id = i.work_id JOIN media_watch_logos l ON l.service_id = 901`,
  );
  const regions = await db.query<{ watch_regions: string }>('SELECT watch_regions FROM media_settings');
  const series = await db.query<{ title_ko: string; root: string; fetched_at: unknown; external_id: string; item_type: string; relation: string; title: string; episodes: unknown; poster_ref: string; same_as: string }>(
    `SELECT w.title_ko, s.root, s.fetched_at, i.external_id, i.item_type, i.relation, i.title, i.episodes, i.poster_ref, i.same_as
       FROM media_series s JOIN media_works w ON w.id = s.work_id JOIN media_series_items i ON i.work_id = s.work_id AND i.provider = s.provider`,
  );
  const pairs = await db.query<{ label: string; item_keys: string; by_user: unknown; episodes: unknown }>(
    'SELECT e.label, p.item_keys, p.by_user, p.episodes FROM media_series_pairs p JOIN media_entries e ON e.id = p.entry_id ORDER BY e.label',
  );
  const added = await db.query<{ title_ko: string; provider: string; external_kind: string; external_id: string; added_at: unknown }>(
    'SELECT w.title_ko, a.provider, a.external_kind, a.external_id, a.added_at FROM media_series_added a JOIN media_works w ON w.id = a.work_id',
  );
  const day = (v: unknown) => (v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));
  return {
    ledger: ledger.map((r) => ({ date: day(r.date), amount: Number(r.amount).toFixed(2), type: r.type, description: r.description, receipt: r.receipt_path })),
    total: ledger.reduce((n, r) => n + Math.round(Number(r.amount) * 100), 0),
    subs: subs.map((r) => ({ name: r.service_name, amount: Number(r.current_amount).toFixed(2), cycle: r.billing_cycle, day: Number(r.billing_day), active: Boolean(r.is_active) })),
    users: users.map((u) => u.email),
    passkeys: passkeys.map((p) => [p.email, p.name, p.rp_id, p.public_key, Number(p.counter)]),
    oidc: oidc.map((o) => [o.email, o.issuer, o.subject, Boolean(o.password_set)]),
    media: media.map((r) => [r.title_ko, r.label, r.status, Number(r.run_number), r.run_status, Number(r.last_episode), r.start_episode, r.finished_on]),
    reviews: reviews.map((r) => [r.body, r.memo]),
    books: books.map((b) => [b.title, b.title_ko, b.book_type, Boolean(b.is_original), b.ownership, Number(b.total_volumes), Number(b.owned_volumes), Number(b.owned_paper), b.cover_ref, b.original_title, b.author, b.artist, b.origin_id]),
    info: info.map((i) => [i.title_ko, i.provider, i.external_id, i.original_title, i.release_date, Number(i.episodes), i.genres, i.poster_ref, i.watch, day(i.watch_fetched_at), i.logo_ref]),
    regions: regions.map((r) => r.watch_regions),
    series: series.map((s) => [s.title_ko, s.root, day(s.fetched_at), s.external_id, s.item_type, s.relation, s.title, Number(s.episodes), s.poster_ref, s.same_as]),
    pairs: pairs.map((p) => [p.label, p.item_keys, Boolean(p.by_user), p.episodes === null ? null : Number(p.episodes)]),
    added: added.map((a) => [a.title_ko, a.provider, a.external_kind, a.external_id, day(a.added_at)]),
    owned: owned.map((r) => [r.item_type, Number(r.quantity), Boolean(r.owned)]),
  };
}

/** 복원한 환경에서 모든 첨부를 저장소 서비스로 읽어 원본과 비교 */
async function readAll(db: DbProvider, env: Env, refs: Iterable<string>): Promise<Map<string, Buffer>> {
  const box = new SecretBox({ env: {}, keyFile: env.paths.secretKeyFile });
  const storage = new StorageService(db, box, { localRoot: env.paths.uploadsDir, timeoutMs: 2000 });
  const out = new Map<string, Buffer>();
  for (const ref of refs) out.set(ref, (await storage.read(ref)).data);
  return out;
}

async function backendOf(db: DbProvider, ref: string): Promise<string> {
  const rows = await db.query<{ backend_id: string }>('SELECT backend_id FROM storage_files WHERE ref = $1', [ref]);
  return rows[0]?.backend_id ?? 'local(legacy)';
}

const sha = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');

describe('미리보기의 버전 설명', () => {
  it('백업과 프로그램의 버전 차이를 알려 준다', () => {
    expect(versionNote('0.3.0', '0.3.0')).toContain('같은 버전');
    expect(versionNote('0.0.0', '0.1.0')).toContain('더 예전 버전');
    expect(versionNote('0.3.0-beta.2', '0.3.0')).toContain('더 예전 버전');
    expect(versionNote('0.3.0', '0.3.0-rc.1')).toContain('더 새 버전');
    expect(versionNote('?', '0.3.0')).toContain('비교하지 못했습니다');
  });
});

describe.each(['sqlite', 'postgres'] as const)('백업·복원 (%s)', (provider) => {
  let src: Source;
  let original: Awaited<ReturnType<typeof snapshot>>;
  let backupFile: string;

  beforeAll(async () => {
    src = await makeSource(provider);
    original = await snapshot(src.db);
    const r = await createBackup(ctxOf(src), 'manual');
    backupFile = r.file;
  }, 60_000);

  afterAll(async () => {
    await src.s3.close();
    await src.db.disconnect().catch(() => undefined);
    await src.env.close();
  });

  it('묶음: manifest·해시가 맞고, 모든 저장소의 첨부 내용이 들어 있고, 비밀값은 없다', async () => {
    const inspected = await inspectArchive(backupFile, { keep: () => true });
    expect(inspected.problems).toEqual([]);
    const m = inspected.manifest!;
    expect(m.db.provider).toBe(provider);
    expect(m.app.version).toBe(readAppVersion());
    expect(m.modules.map((x) => x.name)).toEqual(expect.arrayContaining(['ledger', 'subscription', 'media']));
    expect(m.db.migrations.some((x) => x.module === 'media')).toBe(true);
    // 미디어 기록이 원본에 실제로 들어 있음 (재시청 2회차·후속작 대기·후기·보유/미보유)
    expect(original.media).toEqual([
      ['가짜 애니', '1기', 'watching', 1, 'completed', 2, null, '2026-12-20'],
      ['가짜 애니', '1기', 'watching', 2, 'watching', 1, null, null],
      ['가짜 애니', '2기', 'waiting_sequel', 1, 'completed', 2, 2, '2026-12-20'],
    ]);
    expect(original.reviews).toEqual([['가짜 후기 — 복원 대조용', '메모']]);
    expect(original.owned).toEqual([['goods', 1, false], ['paper_book', 7, true]]);
    expect(original.books).toEqual([
      ['가짜 애니', '가짜 애니', 'manga', true, 'owned', 12, 3, 3, null, 'ニセ漫画', '가짜 작가', '가짜 그림', 'Q900'],
      ['애니 없는 가짜 책', null, null, false, 'planned', 0, 0, 0, expect.stringMatching(/^file:/), null, null, null, null],
    ]);
    expect(original.regions).toEqual(['JP,KR']);
    expect(original.series).toEqual([['가짜 애니', '5001', '2026-12-20', '5003', 'movie', 'sequel', '가짜 애니 극장판', 1, expect.stringMatching(/^file:/), '["tmdb:movie:2001"]']]);
    expect(original.pairs).toEqual([['1기', '["tmdb:season:1001:1","mal:5001"]', false, 13], ['2기', '[]', true, null]]);
    expect(original.added).toEqual([['가짜 애니', 'tmdb', 'movie', '3115', '2026-12-21']]);
    expect(m.db.migrations.some((x) => x.module === 'ledger')).toBe(true);
    expect(m.files).toHaveLength(src.files.size);
    expect(new Set(m.files.map((f) => f.backendKind))).toEqual(new Set(['local', 'nas', 's3']));
    for (const f of m.files) {
      const want = f.ref ? src.files.get(f.ref) : src.files.get(`uploads/${f.key}`);
      expect(want, f.key).toBeDefined();
      expect(f.sha256).toBe(sha(want!));
      expect(sha(inspected.kept.get(f.entry)!)).toBe(f.sha256);
    }
    // 키는 기본으로 넣지 않고, 따로 보관할 키 목록과 지문만 남긴다
    expect(m.keys.find((k) => k.name.startsWith('secret.key'))).toMatchObject({ included: false, source: 'file' });
    expect(m.keys.find((k) => k.name.startsWith('JWT_SECRET'))).toMatchObject({ included: false, source: 'env' });
    expect([...inspected.kept.keys()].some((k) => k.startsWith('keys/'))).toBe(false);
    const all = Buffer.concat([...inspected.kept.values()]).toString('latin1');
    for (const secret of [FAKE_SECRET, 'fake-db-password', 'fake-jwt-secret-not-in-backup', fs.readFileSync(src.env.paths.secretKeyFile, 'utf8').trim()]) {
      expect(all.includes(secret), secret.slice(0, 6)).toBe(false);
    }
    const sidecar = listBackups(src.backupDir)[0]!.sidecar!;
    expect(sidecar).toMatchObject({ dbProvider: provider, files: src.files.size, missingFiles: 0 });
  });

  it('(가) NAS·S3가 없는 새 환경 — 미리보기 후 자동으로 로컬에 되살리고, 거래·구독·첨부가 원본과 같다', async () => {
    const dst = await makeEnv(provider);
    // NAS 끊김(폴더 이름 바꿈), S3 꺼짐
    const moved = `${src.nasDir}-away`;
    fs.renameSync(src.nasDir, moved);
    src.s3.state.down = true;
    try {
      const plan = await planRestore(backupFile, dst.target(), { attachments: 'auto' });
      expect(plan.checks.filter((c) => c.level === 'block')).toEqual([]);
      expect(plan.checks.find((c) => c.title === '버전')).toMatchObject({ level: 'info', detail: expect.stringContaining(`이 프로그램: ${readAppVersion()} (같은 버전)`) });
      expect(plan.backends.filter((b) => b.id !== 'local').map((b) => [b.kind, b.reachable, b.restoreTo]).sort()).toEqual([
        ['nas', false, 'local'],
        ['s3', false, 'local'],
      ]);
      expect(plan.keyMatches).toBe(false); // 새 환경에는 secret.key가 없음
      expect(fs.existsSync(dst.paths.uploadsDir)).toBe(false); // 미리보기는 아무것도 쓰지 않음
      expect(fs.existsSync(dst.paths.lockFile)).toBe(false);

      // 'original'이면 막힘
      const strict = await planRestore(backupFile, dst.target(), { attachments: 'original' });
      expect(strict.blocked).toBe(true);

      const result = await applyRestore(plan, dst.target());
      expect(result.remappedBackends).toHaveLength(2);
      expect(fs.existsSync(dst.paths.lockFile)).toBe(true);

      const db = await dst.open();
      try {
        expect(await snapshot(db)).toEqual(original);
        const got = await readAll(db, dst, src.files.keys());
        for (const [ref, data] of src.files) {
          expect(sha(got.get(ref)!), ref).toBe(sha(data));
          if (ref.startsWith('file:')) expect(await backendOf(db, ref)).toBe('local');
        }
      } finally {
        await db.disconnect();
      }
    } finally {
      fs.renameSync(moved, src.nasDir);
      src.s3.state.down = false;
      await dst.close();
    }
  }, 60_000);

  it('(나) NAS·S3 내용이 사라진 환경 — secret.key를 따로 옮기면 원래 저장소에 다시 쓴다', async () => {
    const dst = await makeEnv(provider);
    const nasBefore = new Map<string, Buffer>();
    const s3Before = new Map(src.s3.objects);
    const walk = (d: string) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name !== MARKER_FILE) nasBefore.set(p, fs.readFileSync(p));
      }
    };
    walk(src.nasDir);
    try {
      for (const p of nasBefore.keys()) fs.rmSync(p);
      src.s3.objects.clear();
      fs.mkdirSync(dst.paths.root, { recursive: true });
      fs.copyFileSync(src.env.paths.secretKeyFile, dst.paths.secretKeyFile);

      const plan = await planRestore(backupFile, dst.target(), { attachments: 'original' });
      expect(plan.checks.filter((c) => c.level === 'block')).toEqual([]);
      expect(plan.keyMatches).toBe(true);
      expect(plan.backends.filter((b) => b.id !== 'local').every((b) => b.reachable && b.restoreTo === 'original' && b.write === b.files)).toBe(true);
      await applyRestore(plan, dst.target());

      expect(src.s3.objects.size).toBe(s3Before.size);
      for (const [k, v] of s3Before) expect(sha(src.s3.objects.get(k)!)).toBe(sha(v));
      for (const [p, v] of nasBefore) expect(sha(fs.readFileSync(p))).toBe(sha(v));
      const db = await dst.open();
      try {
        expect(await snapshot(db)).toEqual(original);
        const got = await readAll(db, dst, src.files.keys());
        for (const [ref, data] of src.files) expect(sha(got.get(ref)!), ref).toBe(sha(data));
      } finally {
        await db.disconnect();
      }
    } finally {
      // 원래 상태로 (다음 시험이 같은 NAS·S3를 씀)
      for (const [p, v] of nasBefore) if (!fs.existsSync(p)) fs.writeFileSync(p, v);
      for (const [k, v] of s3Before) src.s3.objects.set(k, v);
      await dst.close();
    }
  }, 60_000);

  it('미리보기가 막는 경우: DB 종류가 다름 · 프로그램이 오래됨 · 내용 다른 파일 · 깨진 묶음', async () => {
    const other = await makeEnv(provider === 'sqlite' ? 'postgres' : 'sqlite');
    try {
      const plan = await planRestore(backupFile, other.target({ providerSource: 'env' }), { attachments: 'local' });
      expect(plan.blocked).toBe(true);
      expect(plan.checks.find((c) => c.level === 'block')!.title).toBe('DB 종류가 다름');
    } finally {
      await other.close();
    }

    const dst = await makeEnv(provider);
    try {
      // 프로그램에 백업의 마이그레이션이 없음 (더 오래된 프로그램)
      const oldCore = path.join(tmp, `${dst.name}-oldcore`);
      fs.mkdirSync(oldCore);
      const coreFiles = fs.readdirSync(DIRS.coreDir).filter((n) => n.endsWith('.sql')).sort();
      for (const n of coreFiles.slice(0, -1)) fs.copyFileSync(path.join(DIRS.coreDir, n), path.join(oldCore, n));
      const old = await planRestore(backupFile, dst.target({ dirs: { ...DIRS, coreDir: oldCore } }), { attachments: 'local' });
      expect(old.checks.some((c) => c.level === 'block' && c.title === '프로그램이 백업보다 오래됨')).toBe(true);

      // 같은 위치에 내용 다른 파일 → 덮어쓰지 않음
      const m = (await inspectArchive(backupFile)).manifest!;
      const localFile = m.files.find((f) => f.backendId === 'local')!;
      const clash = path.join(dst.paths.uploadsDir, ...localFile.key.split('/'));
      fs.mkdirSync(path.dirname(clash), { recursive: true });
      fs.writeFileSync(clash, 'different content');
      const conflict = await planRestore(backupFile, dst.target(), { attachments: 'local' });
      expect(conflict.blocked).toBe(true);
      expect(conflict.backends.find((b) => b.id === 'local')!.conflict).toBe(1);
      await expect(applyRestore(conflict, dst.target())).rejects.toMatchObject({ code: 'RESTORE_BLOCKED' });
      expect(fs.readFileSync(clash, 'utf8')).toBe('different content');
      fs.rmSync(clash);

      // 깨진 묶음 (가운데 바이트 바꿈)
      const broken = path.join(tmp, `${dst.name}-broken.tar.gz`);
      const bytes = fs.readFileSync(backupFile);
      bytes[Math.floor(bytes.length / 2)] = bytes[Math.floor(bytes.length / 2)]! ^ 0xff;
      fs.writeFileSync(broken, bytes);
      const bad = await planRestore(broken, dst.target(), { attachments: 'local' });
      expect(bad.blocked).toBe(true);
      expect(bad.checks.some((c) => c.level === 'block' && c.title === '백업 파일 확인')).toBe(true);
      expect(fs.existsSync(dst.paths.lockFile)).toBe(false);
    } finally {
      await dst.close();
    }
  }, 60_000);

  it('화이트리스트가 있던 예전 버전의 백업도 오류 없이 복원되고, 새 마이그레이션이 표를 지운다', async () => {
    const { FileMigrationRunner } = await import('@fieldstack/core');
    const old = await makeEnv(provider);
    const dst = await makeEnv(provider);
    const oldCore = path.join(tmp, `${old.name}-before-017`);
    fs.mkdirSync(oldCore);
    for (const n of fs.readdirSync(DIRS.coreDir).filter((f) => f.endsWith('.sql') && f < '017')) fs.copyFileSync(path.join(DIRS.coreDir, n), path.join(oldCore, n));
    try {
      const db0 = await old.open();
      await new FileMigrationRunner(db0, 'core', oldCore).run();
      await db0.query('INSERT INTO users (id, email, password_hash) VALUES ($1, $2, $3)', [crypto.randomUUID(), 'old@example.test', 'fake-hash']);
      await db0.query("INSERT INTO whitelist_rules (type, value, enabled) VALUES ('email', 'old@example.test', TRUE), ('domain', 'example.test', FALSE)");
      await db0.query("INSERT INTO system_settings (key, value) VALUES ('auth.registration', 'open')");
      const box = new SecretBox({ env: {}, keyFile: old.paths.secretKeyFile });
      const storage = new StorageService(db0, box, { localRoot: old.paths.uploadsDir });
      await storage.init();
      const { file } = await createBackup(
        {
          db: db0, provider, paths: old.paths, backupDir: path.join(old.paths.root, 'backups', 'app'), secretBox: box, storage,
          coreMigrationsDir: oldCore, modulesDir: DIRS.modulesDir, env: {}, includeSecretKey: false,
        },
        'manual',
      );
      await db0.disconnect();

      const plan = await planRestore(file, dst.target(), { attachments: 'local' });
      expect(plan.checks.filter((c) => c.level === 'block')).toEqual([]);
      expect(plan.manifest!.db.tables.find((t) => t.name === 'whitelist_rules')?.rows).toBe(2);
      expect(plan.pendingMigrations).toBeGreaterThan(0);
      await applyRestore(plan, dst.target());

      const db = await dst.open();
      try {
        expect((await db.query<{ email: string; display_name: string | null }>('SELECT email, display_name FROM users'))).toEqual([{ email: 'old@example.test', display_name: null }]);
        await expect(db.query('SELECT * FROM whitelist_rules')).rejects.toThrow();
        expect(await db.query('SELECT id FROM invite_links')).toEqual([]);
        expect(await db.query('SELECT id FROM oidc_identities')).toEqual([]);
        expect(await db.query("SELECT value FROM system_settings WHERE key = 'auth.registration'")).toEqual([{ value: 'true' }]);
      } finally {
        await db.disconnect();
      }
    } finally {
      await old.close();
      await dst.close();
    }
  }, 60_000);

  it.each([
    ['첨부를 쓴 뒤', 'files-done'],
    ['DB를 준비한 뒤 (바꾸기 전)', provider === 'sqlite' ? 'db-prepared' : 'pg-data'],
  ])('복원이 %s 실패하면 기존 데이터는 그대로이고 이번에 쓴 첨부는 지운다', async (_label, failAt) => {
    const dst = await makeEnv(provider);
    try {
      // 이미 쓰던 환경 (사용자 1명)
      const db0 = await dst.open();
      await migrate(db0);
      await db0.query('INSERT INTO users (id, email, password_hash) VALUES ($1, $2, $3)', [crypto.randomUUID(), 'keep@example.test', 'x']);
      await db0.disconnect();
      fs.writeFileSync(dst.paths.lockFile, '{}');
      const plan = await planRestore(backupFile, dst.target(), { attachments: 'local' as AttachmentMode });
      expect(plan.blocked).toBe(false);
      expect(plan.needsPreBackup).toBe(true);
      expect(plan.checks.some((c) => c.title === '지금 데이터를 바꿈')).toBe(true);

      const err = await applyRestore(plan, dst.target(), {
        onStep: (s) => {
          if (s === failAt) throw new Error(`시험: ${s}에서 실패`);
        },
      }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(RestoreError);
      expect((err as RestoreError).hint).toContain('기존 데이터는 그대로');
      expect((err as RestoreError).rolledBack.length).toBe(plan.backends.reduce((n, b) => n + b.write, 0));

      const db = await dst.open();
      try {
        expect((await db.query<{ email: string }>('SELECT email FROM users')).map((u) => u.email)).toEqual(['keep@example.test']);
        expect(Number((await db.query<{ n: unknown }>('SELECT COUNT(*) AS n FROM ledger_entries'))[0]!.n)).toBe(0);
      } finally {
        await db.disconnect();
      }
      const left = fs.existsSync(dst.paths.uploadsDir) ? fs.readdirSync(dst.paths.uploadsDir, { recursive: true }).filter((n) => fs.statSync(path.join(dst.paths.uploadsDir, String(n))).isFile()) : [];
      expect(left).toEqual([]);
      expect(fs.readdirSync(dst.paths.root).filter((n) => n.startsWith('.restore') || n.includes('.restore-'))).toEqual([]);
      if (provider === 'sqlite') expect(fs.readdirSync(dst.paths.dbDir).filter((n) => n.includes('restore'))).toEqual([]);
    } finally {
      await dst.close();
    }
  }, 60_000);
});

// ── 백업 실패·보관 규칙 ─────────────────────────────────────────

describe('백업 실패와 보관 규칙 (SQLite)', () => {
  let src: Source;
  let manager: BackupManager;
  let failAt: { step: string; code: string } | null = null;

  beforeAll(async () => {
    src = await makeSource('sqlite');
    writeBackupSettings(src.env.paths, { ...defaultBackupSettings(), schedule: { enabled: false, cron: '30 3 * * *', timezone: 'UTC' }, retention: { keepLast: 2, maxAgeDays: null } });
    manager = new BackupManager({
      db: src.db,
      provider: 'sqlite',
      paths: src.env.paths,
      backupDir: () => src.backupDir,
      backupDirSource: () => 'default',
      secretBox: src.box,
      storage: src.storage,
      scheduler: Scheduler.getInstance(),
      coreMigrationsDir: DIRS.coreDir,
      modulesDir: DIRS.modulesDir,
      env: {},
      restoreTarget: () => src.env.target(),
      onBackupStep: (step) => {
        if (failAt && failAt.step === step) throw Object.assign(new Error(`시험: ${failAt.code}`), { code: failAt.code });
      },
    });
  }, 60_000);

  afterAll(async () => {
    await src.s3.close();
    await src.db.disconnect().catch(() => undefined);
  });

  const files = () => fs.readdirSync(src.backupDir).sort();

  it('실패한 백업은 반쪽 파일을 남기지 않고, 이전 정상 백업을 지우지 않으며, 기록에 이유가 남는다', async () => {
    const good = await manager.runBackup('manual');
    expect(good.status).toBe('ok');
    const before = files();
    expect(before).toEqual([good.file, `${good.file}.json`]);

    const cases: [string, () => void | Promise<void>, () => void | Promise<void>, string][] = [
      ['디스크 공간 없음', () => { failAt = { step: 'files', code: 'ENOSPC' }; }, () => { failAt = null; }, 'BACKUP_NO_SPACE'],
      ['쓰기 금지', () => { failAt = { step: 'write', code: 'EACCES' }; }, () => { failAt = null; }, 'BACKUP_DIR_NOT_WRITABLE'],
      ['NAS 끊김', () => fs.renameSync(src.nasDir, `${src.nasDir}-off`), () => fs.renameSync(`${src.nasDir}-off`, src.nasDir), 'BACKUP_STORAGE_UNAVAILABLE'],
      ['S3 꺼짐', () => { src.s3.state.down = true; }, () => { src.s3.state.down = false; }, 'BACKUP_STORAGE_UNAVAILABLE'],
    ];
    for (const [label, breakIt, fixIt, code] of cases) {
      await breakIt();
      try {
        const r = await manager.runBackup('scheduled');
        expect({ label, status: r.status, code: r.error?.code }).toEqual({ label, status: 'failed', code });
        expect(r.error!.hint).toBeTruthy();
        expect(files()).toEqual(before);
      } finally {
        await fixIt();
      }
    }
    const hist = readHistory(src.env.paths);
    expect(hist.slice(0, 4).map((h) => h.status)).toEqual(['failed', 'failed', 'failed', 'failed']);
    expect(manager.lastSuccess()!.file).toBe(good.file);
    expect(manager.lastAttempt()!.status).toBe('failed');
  }, 60_000);

  it('보관 정리는 성공한 백업만 센다 — 기록(.json) 없는 묶음은 세지도 지우지도 않고, 가장 새 정상 백업은 남긴다', async () => {
    const stray = path.join(src.backupDir, 'fieldstack-backup-20200101-000000-abcd.tar.gz');
    fs.writeFileSync(stray, 'not a real backup');
    const made: string[] = [];
    for (let i = 0; i < 3; i++) {
      const r = await manager.runBackup('manual');
      expect(r.status).toBe('ok');
      made.push(r.file!);
    }
    const ok = listBackups(src.backupDir).filter((b) => b.sidecar).map((b) => b.name);
    expect(ok).toEqual([made[2], made[1]]); // keepLast 2
    expect(fs.existsSync(stray)).toBe(true);
    expect(readHistory(src.env.paths)[0]!.pruned.length).toBeGreaterThan(0);
  }, 60_000);

  it('화면에서 한 복원이 실패해도 복원 직전 자동 백업의 파일 이름이 기록에 남는다', async () => {
    const good = await manager.runBackup('manual');
    manager.setMaintenanceRunner({ runMaintenance: () => Promise.reject(new Error('시험: 멈추지 못함')) });
    const { plan, done } = await manager.startRestore(good.file!, 'auto');
    expect(plan.needsPreBackup).toBe(true);
    const entry = await done;
    expect(entry).toMatchObject({ type: 'restore', status: 'failed', file: good.file });
    const pre = (entry.detail as { preRestoreBackup: string | null }).preRestoreBackup;
    expect(pre).not.toBe(good.file);
    expect(listBackups(src.backupDir).find((b) => b.name === pre)?.sidecar?.trigger).toBe('pre-restore');
    expect(readHistory(src.env.paths)[0]!.detail).toMatchObject({ preRestoreBackup: pre });
  }, 60_000);

  it('jwt.key는 secret.key와 같은 규칙: 기본은 빼고 지문만, 켜면 넣고, 복원 때 되살린다', async () => {
    const jwtFile = src.env.paths.jwtKeyFile;
    const settings = loadSettings({ env: { FIELDSTACK_DATA_DIR: src.env.paths.root }, cwd: tmp, projectRoot: tmp, home: tmp });
    const secrets = resolveJwtSecrets(settings);
    const text = fs.readFileSync(jwtFile, 'utf8');
    const backupDir = path.join(tmp, 'jwt-backups');
    const note = (m: { keys: { name: string }[] }) => m.keys.find((k) => k.name.startsWith('JWT_SECRET'));

    const plain = await inspectArchive((await createBackup(ctxOf(src, { env: {}, backupDir }), 'manual')).file, { keep: () => true });
    expect(note(plain.manifest!)).toMatchObject({ included: false, source: 'file', fingerprint: expect.stringMatching(/^[0-9a-f]{16}$/) });
    expect(Buffer.concat([...plain.kept.values()]).includes(secrets.access)).toBe(false);

    const { file } = await createBackup(ctxOf(src, { env: {}, backupDir, includeSecretKey: true }), 'manual');
    const kept = await inspectArchive(file, { keep: (e) => e.startsWith('keys/') });
    expect([...kept.kept.keys()].sort()).toEqual(['keys/jwt.key', 'keys/secret.key']);
    expect(note(kept.manifest!)).toMatchObject({ included: true, source: 'file' });

    // 다른 키를 쓰던 환경에 복원: 백업의 키로 바꾸고 예전 파일은 옆에 남긴다
    const dst = await makeEnv('sqlite');
    fs.writeFileSync(dst.paths.jwtKeyFile, 'old-key-file');
    const result = await applyRestore(await planRestore(file, dst.target(), { attachments: 'local' }), dst.target());
    expect(fs.readFileSync(dst.paths.jwtKeyFile, 'utf8')).toBe(text);
    expect(fs.readFileSync(result.previousJwtKeyFile!, 'utf8')).toBe('old-key-file');
    if (process.platform !== 'win32') expect(fs.statSync(dst.paths.jwtKeyFile).mode & 0o777).toBe(0o600);

    // 환경변수로 정한 환경에서는 파일을 쓰지 않는다
    const envDst = await makeEnv('sqlite');
    const target = { ...envDst.target(), env: { JWT_SECRET: 'x'.repeat(40), JWT_REFRESH_SECRET: 'y'.repeat(40) } };
    await applyRestore(await planRestore(file, target, { attachments: 'local' }), target);
    expect(fs.existsSync(envDst.paths.jwtKeyFile)).toBe(false);
  }, 60_000);

  it('백업 폴더 경로를 만들 수 없으면 실패로 기록한다', async () => {
    const blocker = path.join(tmp, 'not-a-dir');
    fs.writeFileSync(blocker, 'x');
    await expect(createBackup(ctxOf(src, { backupDir: path.join(blocker, 'backups') }), 'cli')).rejects.toBeInstanceOf(BackupError);
  });
});
