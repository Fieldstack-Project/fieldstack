import fs from 'node:fs';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { DbProvider } from '@fieldstack/core' with { 'resolution-mode': 'import' };

import type { DbConfigInput } from '../setup/installer';
import { pgliteProvider } from '../test-support/pglite-db';
import {
  ADMIN,
  SETUP_CODE,
  createHarness,
  getJson,
  postComplete,
  type Harness,
} from '../test-support/runtime-harness';

// 단계 5: trust proxy 설정(기본 꺼짐), 컨테이너에서 DB 자동 준비 끄기, 환경변수로 정한 DB로 설치.

let h: Harness;

beforeEach(async () => {
  h = await createHarness();
});

afterEach(async () => {
  await h.cleanup();
});

async function failLogin(url: string, email: string, forwardedFor?: string): Promise<number> {
  const res = await fetch(`${url}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(forwardedFor ? { 'X-Forwarded-For': forwardedFor } : {}) },
    body: JSON.stringify({ email, password: 'wrong-password-x' }),
  });
  await res.text();
  return res.status;
}

/**
 * 한 주소에서 서로 다른 이메일로 5번 틀린다 (대상 기준으로는 잠기지 않고 IP 기준으로만 잠김).
 * 5번째 실패에서 잠기므로 그 응답은 429.
 */
async function failFiveFrom(url: string, ip: string): Promise<void> {
  for (let i = 0; i < 4; i++) {
    expect(await failLogin(url, `nobody${i}@example.test`, ip)).toBe(401);
  }
  expect(await failLogin(url, 'nobody4@example.test', ip)).toBe(429);
}

describe('trust proxy (리버스 프록시 뒤의 실제 접속 주소)', () => {
  it('기본(꺼짐): X-Forwarded-For를 믿지 않아 모든 요청이 연결한 주소(127.0.0.1) 하나로 묶인다', async () => {
    const s = await h.start();
    await postComplete(s.url);
    await failFiveFrom(s.url, '203.0.113.10');
    // 헤더만 바꿔서는 피할 수 없다 (같은 127.0.0.1로 잠김)
    expect(await failLogin(s.url, 'other@example.test', '198.51.100.20')).toBe(429);
    expect(await failLogin(s.url, 'other2@example.test')).toBe(429);
  });

  it('켜면(on) 믿는 프록시(같은 컴퓨터)가 알려 준 실제 클라이언트 주소로 센다', async () => {
    h.setEnv('FIELDSTACK_TRUST_PROXY', 'on');
    const s = await h.start();
    await postComplete(s.url);
    await failFiveFrom(s.url, '203.0.113.10');
    // 잠긴 것은 203.0.113.10뿐
    expect(await failLogin(s.url, 'other@example.test', '203.0.113.10')).toBe(429);
    // 다른 클라이언트는 영향 없음
    expect(await failLogin(s.url, 'other@example.test', '198.51.100.20')).toBe(401);
    // 프록시를 거치지 않은 같은 컴퓨터의 직접 연결(127.0.0.1)도 영향 없음
    expect(await failLogin(s.url, 'other2@example.test')).toBe(401);
    // 여러 프록시를 거친 경우: 믿는 주소를 건너뛰고 처음 나오는 바깥 주소를 쓴다
    expect(await failLogin(s.url, 'other3@example.test', '203.0.113.10, 10.0.0.5')).toBe(429);
  });

  it('주소 목록으로 켜면 그 주소에서 온 연결의 헤더만 믿는다 (여기서는 127.0.0.1이 목록에 없음 → 꺼짐과 같음)', async () => {
    h.setEnv('FIELDSTACK_TRUST_PROXY', '10.9.9.9, 172.16.0.0/12');
    const s = await h.start();
    await postComplete(s.url);
    await failFiveFrom(s.url, '203.0.113.10');
    expect(await failLogin(s.url, 'other@example.test', '198.51.100.20')).toBe(429);
  });
});

describe('설치 마법사의 DB 자동 준비 끄기 (컨테이너)', () => {
  it('FIELDSTACK_DB_AUTO_SETUP=off면 감지·자동 준비를 하지 않고 URL 입력만 남긴다', async () => {
    h.setEnv('FIELDSTACK_DB_AUTO_SETUP', 'off');
    const s = await h.start();
    const headers = { 'x-setup-code': SETUP_CODE };

    const opts = await fetch(`${s.url}/setup/db/options`, { headers });
    expect(await opts.json()).toMatchObject({ success: true, data: { autoSetup: false, fromEnv: null } });

    const detect = await fetch(`${s.url}/setup/db/detect`, { headers });
    expect(await detect.json()).toMatchObject({ data: { runtimes: [], autoSetup: false } });

    const provision = await fetch(`${s.url}/setup/db/provision`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ runtime: 'docker' }),
    });
    expect(provision.status).toBe(403);
    expect(await provision.json()).toMatchObject({ code: 'DB_AUTO_SETUP_DISABLED' });

    // 설치 코드 없이는 이 정보도 볼 수 없다
    expect((await fetch(`${s.url}/setup/db/options`)).status).toBe(403);

    // URL을 직접 넣는 설치는 그대로 된다
    const r = await postComplete(s.url);
    expect(r.events.filter((e) => e.status === 'error')).toEqual([]);
  });

  it('기본값(켜짐)은 예전과 같다', async () => {
    const s = await h.start();
    const opts = await getJson(s.url, '/setup/status');
    expect(opts.status).toBe(200);
    const res = await fetch(`${s.url}/setup/db/options`, { headers: { 'x-setup-code': SETUP_CODE } });
    expect(await res.json()).toMatchObject({ data: { autoSetup: true, fromEnv: null } });
  });
});

describe('환경변수로 정한 DB로 설치 (Docker Compose)', () => {
  it('DB_PROVIDER·DATABASE_URL이 환경변수면 그 DB에 설치하고, 비밀번호는 화면·설정 파일에 남기지 않는다', async () => {
    const secretUrl = 'postgres://fieldstack:very-secret-password@db:5432/fieldstack';
    h.setEnv('DB_PROVIDER', 'postgres');
    h.setEnv('DATABASE_URL', secretUrl);
    const seen: DbConfigInput[] = [];
    const openSetupDb = async (cfg: DbConfigInput): Promise<DbProvider> => {
      seen.push(cfg);
      const p = pgliteProvider(h.pg);
      await p.connect();
      return p;
    };
    const s = await h.start({ openSetupDb });

    const res = await fetch(`${s.url}/setup/db/options`, { headers: { 'x-setup-code': SETUP_CODE } });
    const body = (await res.json()) as { data: { fromEnv: { provider: string; display: string } } };
    expect(body.data.fromEnv.provider).toBe('postgres');
    expect(body.data.fromEnv.display).toBe('postgres://fieldstack:***@db:5432/fieldstack');
    expect(JSON.stringify(body)).not.toContain('very-secret-password');

    // 화면이 다른 DB를 보내도 환경변수 DB를 쓴다
    const r = await postComplete(s.url, { admin: ADMIN, db: { provider: 'sqlite', sqlitePath: 'other.db' } });
    expect(r.events.filter((e) => e.status === 'error')).toEqual([]);
    expect(seen.every((c) => c.provider === 'postgres' && c.url === secretUrl)).toBe(true);
    expect(fs.existsSync(path.join(h.dataDir, 'other.db'))).toBe(false);

    const configText = fs.readFileSync(path.join(h.dataDir, 'fieldstack.config.json'), 'utf-8');
    expect(configText).not.toContain('very-secret-password');
    expect((JSON.parse(configText) as { db: unknown }).db).toEqual({ provider: 'postgres' });
    expect(s.runtime.currentMode).toBe('ready');
  });
});
