import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import type { PGlite } from '@electric-sql/pglite';

import type { DbProvider } from '@fieldstack/core' with { 'resolution-mode': 'import' };

import { initSettings, resetSettingsForTest } from '../config/settings';
import { defaultRuntimeDeps, ServerRuntime, type RuntimeDeps } from '../runtime';
import { listenLocal } from './listen';
import { createTestPg, pgliteProvider } from './pglite-db';

// ── 설치 흐름 시험용 도구 ───────────────────────────────────────
// 임시 폴더(데이터 루트·실행 폴더) + PGlite + 127.0.0.1의 빈 포트에 진짜 HTTP 서버.

export const SETUP_CODE = 'TEST-CODE-0001';
export const DB_INPUT = { provider: 'postgres' as const, url: 'postgres://fs:fake-password@127.0.0.1:5432/fs_test' };
export const ADMIN = { email: 'admin@example.test', password: 'Fake-Password-1', pin: '4826' };

export interface Harness {
  tmp: string;
  dataDir: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  pg: PGlite;
  /** 다음 start부터 쓸 환경변수 (재시작해도 유지 — 서버 밖에서 준 값처럼) */
  setEnv(name: string, value: string | undefined): void;
  /** 같은 데이터 루트·DB로 "서버를 새로 켠다" (재시작 흉내) */
  start(overrides?: Partial<RuntimeDeps>): Promise<Server>;
  cleanup(): Promise<void>;
}

export interface Server {
  runtime: ServerRuntime;
  url: string;
  close(): Promise<void>;
}

export async function createHarness(): Promise<Harness> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-install-'));
  const dataDir = path.join(tmp, 'data');
  const appDir = path.join(tmp, 'app');
  const cwd = path.join(appDir, 'apps', 'api');
  fs.mkdirSync(cwd, { recursive: true });
  const pg = await createTestPg();
  const servers: Server[] = [];

  const env: NodeJS.ProcessEnv = {
    FIELDSTACK_DATA_DIR: dataDir,
    FIELDSTACK_SETUP_CODE: SETUP_CODE,
    NODE_ENV: 'test',
  };

  const external: Record<string, string> = {};

  const harness: Harness = {
    tmp,
    dataDir,
    cwd,
    env,
    pg,
    setEnv(name, value) {
      if (value === undefined) delete external[name];
      else external[name] = value;
    },
    async start(overrides = {}) {
      // 새 프로세스처럼: 설정을 처음부터 다시 읽는다 (같은 env 객체·데이터 루트)
      for (const key of Object.keys(env)) {
        if (!['FIELDSTACK_DATA_DIR', 'FIELDSTACK_SETUP_CODE', 'NODE_ENV'].includes(key)) delete env[key];
      }
      Object.assign(env, external);
      resetSettingsForTest();
      initSettings({ env, cwd, projectRoot: appDir, home: path.join(tmp, 'home') });

      const connect = async (): Promise<DbProvider> => {
        const p = pgliteProvider(pg);
        await p.connect();
        return p;
      };
      const runtime = new ServerRuntime(
        defaultRuntimeDeps({
          connectDb: connect,
          releaseDb: async (db) => db.disconnect(),
          openSetupDb: connect,
          loadModules: async () => undefined,
          retryDelaysMs: [30, 30, 30],
          env,
          ...overrides,
        }),
      );
      const httpServer = http.createServer(runtime.handle);
      await listenLocal(httpServer);
      const addr = httpServer.address() as { address: string; port: number; family: string };
      runtime.setListenInfo({ address: addr.address, port: addr.port, family: addr.family });
      await runtime.boot();
      const server: Server = {
        runtime,
        url: `http://127.0.0.1:${addr.port}`,
        async close() {
          await runtime.shutdown();
          httpServer.closeAllConnections();
          await new Promise<void>((resolve) => httpServer.close(() => resolve()));
        },
      };
      servers.push(server);
      return server;
    },
    async cleanup() {
      for (const s of servers) await s.close().catch(() => undefined);
      await pg.close().catch(() => undefined);
      resetSettingsForTest();
      fs.rmSync(tmp, { recursive: true, force: true });
    },
  };
  return harness;
}

export interface SseEvent {
  step: string;
  status: 'running' | 'done' | 'error';
  message: string;
  code?: string;
  hint?: string;
  error?: string;
  evidence?: { kind: string }[];
  /** 마지막 이벤트(step: 'session')에만 */
  session?: { email: string; isAdmin: boolean; tokens: { accessToken: string; refreshToken: string } };
}

/** POST /setup/complete — SSE면 이벤트 목록, 아니면 JSON 오류 */
export async function postComplete(
  url: string,
  body: unknown = { admin: ADMIN, db: DB_INPUT },
  code: string | null = SETUP_CODE,
): Promise<{ status: number; events: SseEvent[]; json: Record<string, unknown> | null }> {
  const res = await fetch(`${url}/setup/complete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(code ? { 'x-setup-code': code } : {}) },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if ((res.headers.get('content-type') ?? '').includes('text/event-stream')) {
    const events = text
      .split('\n')
      .filter((l) => l.startsWith('data: '))
      .map((l) => JSON.parse(l.slice(6)) as SseEvent);
    return { status: res.status, events, json: null };
  }
  return { status: res.status, events: [], json: JSON.parse(text) as Record<string, unknown> };
}

export async function getJson(url: string, pathname: string, token?: string) {
  const res = await fetch(`${url}${pathname}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> & { data?: Record<string, unknown> } };
}

export async function sendJson(
  url: string,
  method: string,
  pathname: string,
  body: unknown,
  opts: { token?: string | undefined; setupCode?: string; headers?: Record<string, string> } = {},
) {
  const res = await fetch(`${url}${pathname}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
      ...(opts.setupCode ? { 'x-setup-code': opts.setupCode } : {}),
      ...opts.headers,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : {}) as Record<string, unknown> & { data?: Record<string, unknown> } };
}

/** 로그인해서 access token을 받는다 */
export async function login(url: string, email: string, password: string): Promise<string | null> {
  const r = await sendJson(url, 'POST', '/auth/login', { email, password });
  if (r.status !== 200) return null;
  const data = r.body.data as { type: string; tokens?: { accessToken: string } };
  return data.type === 'session' ? (data.tokens?.accessToken ?? null) : null;
}

export async function waitFor(check: () => Promise<boolean> | boolean, timeoutMs = 3000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('waitFor: timed out');
}

export async function countUsers(pg: PGlite): Promise<number> {
  try {
    const r = await pg.query<{ n: number | bigint }>('SELECT COUNT(*) AS n FROM users');
    return Number(r.rows[0]?.n ?? 0);
  } catch {
    return 0;
  }
}
