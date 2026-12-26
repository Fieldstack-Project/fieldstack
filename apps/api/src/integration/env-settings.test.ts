import fs from 'node:fs';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { log } from '../middleware/logger';
import { ADMIN, createHarness, getJson, postComplete, sendJson, type Harness, type Server } from '../test-support/runtime-harness';

// `.env`로 정하는 서버 기본값 (결정 #19 바뀜): JWT 비밀값 자동 생성, 로그인 기간과 "로그인 상태 유지", 기본 언어,
// CORS, FORCE_HTTPS, 로그 수준. 진짜 HTTP 서버로 확인한다.

let h: Harness;

beforeEach(async () => {
  h = await createHarness();
});
afterEach(async () => {
  await h.cleanup();
});

interface Tokens {
  accessToken: string;
  refreshToken: string;
}

async function login(s: Server, remember?: boolean): Promise<Tokens> {
  const r = await sendJson(s.url, 'POST', '/auth/login', {
    email: ADMIN.email,
    password: ADMIN.password,
    ...(remember === undefined ? {} : { remember }),
  });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return (r.body.data as { tokens: Tokens }).tokens;
}

const jwtKeyFile = () => path.join(h.dataDir, 'jwt.key');

describe('JWT 비밀값 자동 생성', () => {
  it('운영 모드에서 비밀값 없이 설치되고, 서버를 다시 켜도 로그인이 이어진다', async () => {
    h.setEnv('NODE_ENV', 'production');
    const s1 = await h.start();
    expect((await getJson(s1.url, '/setup/status')).body.data).not.toHaveProperty('secrets');
    expect(fs.existsSync(jwtKeyFile())).toBe(false); // 앱이 처음 시작할 때 만든다
    const installed = (await postComplete(s1.url)).events.at(-1)!.session!.tokens;
    const key = fs.readFileSync(jwtKeyFile(), 'utf-8');
    if (process.platform !== 'win32') expect(fs.statSync(jwtKeyFile()).mode & 0o777).toBe(0o600);
    await s1.close();

    const s2 = await h.start();
    expect((await getJson(s2.url, '/auth/me', installed.accessToken)).status).toBe(200);
    expect(fs.readFileSync(jwtKeyFile(), 'utf-8')).toBe(key);
    // 설정 출처 화면에는 값이 없다
    const sources = JSON.stringify((await getJson(s2.url, '/admin/settings/sources', installed.accessToken)).body);
    for (const line of key.split('\n').filter((l) => l.startsWith('JWT_'))) expect(sources).not.toContain(line.split('=')[1]);
    await s2.close();

    // 키 파일을 잃으면 새로 만든다 — 예전 access 토큰만 못 쓰게 되고 다시 로그인하면 된다
    fs.rmSync(jwtKeyFile());
    const s3 = await h.start();
    expect((await getJson(s3.url, '/auth/me', installed.accessToken)).status).toBe(401);
    await login(s3);
  });

  it('예전처럼 환경변수로 정한 설치는 그 값을 계속 쓴다', async () => {
    h.setEnv('JWT_SECRET', 'fake-old-access-secret-fake-old-access-1');
    h.setEnv('JWT_REFRESH_SECRET', 'fake-old-refresh-secret-fake-old-refresh');
    const s = await h.start();
    const { accessToken } = (await postComplete(s.url)).events.at(-1)!.session!.tokens;
    expect(fs.existsSync(jwtKeyFile())).toBe(false);
    await s.close();
    expect((await getJson((await h.start()).url, '/auth/me', accessToken)).status).toBe(200);
  });

  it('설치된 서버에 너무 짧은 값을 넣으면 앱을 시작하지 않고 이유를 보여 준다', async () => {
    const s1 = await h.start();
    await postComplete(s1.url);
    await s1.close();
    h.setEnv('JWT_SECRET', 'too-short-value');
    const s2 = await h.start();
    const status = await getJson(s2.url, '/setup/status');
    expect(status.body.data).toMatchObject({ installed: true, state: 'error', error: { code: 'CONFIG_INVALID' } });
    expect(JSON.stringify(status.body)).toContain('JWT_SECRET');
    expect(JSON.stringify(status.body)).not.toContain('too-short-value');
  });
});

describe('로그인이 이어지는 시간', () => {
  /** 남은 시간(초) — 끝나는 시각이 가장 먼 세션 */
  async function secondsLeft(): Promise<{ remember: boolean; left: number }[]> {
    const { rows } = await h.pg.query<{ remember: boolean; expires_at: string | Date }>(
      'SELECT remember, expires_at FROM sessions ORDER BY expires_at',
    );
    return rows.map((r) => ({ remember: r.remember, left: Math.round((new Date(r.expires_at).getTime() - Date.now()) / 1000) }));
  }
  const near = (value: number, expected: number) => expect(Math.abs(value - expected)).toBeLessThan(30);

  it('보통 로그인은 SESSION_DURATION, "로그인 상태 유지"는 SESSION_DURATION_REMEMBER — 토큰을 바꿔도 그대로', async () => {
    h.setEnv('SESSION_DURATION', '2h');
    h.setEnv('SESSION_DURATION_REMEMBER', '10d');
    const s = await h.start();
    await postComplete(s.url);
    await h.pg.query('DELETE FROM sessions');
    const normal = await login(s);
    const kept = await login(s, true);
    const check = async () => {
      const [a, b] = await secondsLeft();
      expect([a!.remember, b!.remember]).toEqual([false, true]);
      near(a!.left, 2 * 3600);
      near(b!.left, 10 * 24 * 3600);
    };
    await check();
    for (const t of [normal, kept])
      expect((await sendJson(s.url, 'POST', '/auth/refresh', { refreshToken: t.refreshToken })).status).toBe(200);
    await check();
  });

  it('기간이 지나면 401로 끝난다', async () => {
    const s = await h.start();
    await postComplete(s.url);
    const t = await login(s, true);
    await h.pg.query("UPDATE sessions SET expires_at = '2020-01-01T00:00:00Z'");
    expect((await sendJson(s.url, 'POST', '/auth/refresh', { refreshToken: t.refreshToken })).status).toBe(401);
  });
});

describe('DEFAULT_LANGUAGE', () => {
  async function detected(s: Server, token: string, candidates: string[]) {
    const r = await sendJson(s.url, 'POST', '/core/users/me/settings/detect-language', { candidates }, { token });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return (r.body.data as { language: string }).language;
  }

  it('정한 값을 화면에 알려 주고, 브라우저 언어가 맞지 않을 때만 쓴다', async () => {
    h.setEnv('DEFAULT_LANGUAGE', 'ko');
    const s = await h.start();
    expect((await getJson(s.url, '/setup/status')).body.data).toMatchObject({ state: 'setup', defaultLanguage: 'ko' });
    const token = (await postComplete(s.url)).events.at(-1)!.session!.tokens.accessToken;
    expect((await getJson(s.url, '/setup/status')).body.data).toMatchObject({ state: 'ready', defaultLanguage: 'ko' });
    expect(await detected(s, token, ['fr-FR'])).toBe('ko');
  });

  it('브라우저 언어가 맞으면 그것을 쓴다', async () => {
    h.setEnv('DEFAULT_LANGUAGE', 'ko');
    const s = await h.start();
    const token = (await postComplete(s.url)).events.at(-1)!.session!.tokens.accessToken;
    expect(await detected(s, token, ['en-GB'])).toBe('en');
  });
});

describe('ALLOWED_ORIGINS·FORCE_HTTPS·LOG_LEVEL', () => {
  const allowed = async (s: Server, origin: string) =>
    (await fetch(`${s.url}/health`, { headers: { Origin: origin } })).headers.get('access-control-allow-origin');

  it('ALLOWED_ORIGINS에 적은 주소만 CORS를 허용하고, 패스키 기본 주소로도 쓴다', async () => {
    h.setEnv('ALLOWED_ORIGINS', 'https://a.example.test,https://b.example.test');
    const s = await h.start();
    expect(await allowed(s, 'https://a.example.test')).toBe('https://a.example.test');
    expect(await allowed(s, 'https://evil.example.test')).toBeNull();
    const token = (await postComplete(s.url)).events.at(-1)!.session!.tokens.accessToken;
    expect((await getJson(s.url, '/admin/security', token)).body.data).toMatchObject({
      passkeyDefaultOrigins: ['https://a.example.test', 'https://b.example.test'],
    });
  });

  it('FORCE_HTTPS: http로 온 화면은 https로 돌려보내고, 그 밖의 요청은 막고, https에는 HSTS를 붙인다', async () => {
    h.setEnv('FORCE_HTTPS', 'on');
    h.setEnv('TRUST_PROXY', 'on');
    h.setEnv('APP_URL', 'https://fieldstack.example.test');
    const s = await h.start();
    const via = (proto: string, init: RequestInit = {}, pathname = '/some/page?x=1') =>
      fetch(`${s.url}${pathname}`, {
        redirect: 'manual',
        ...init,
        headers: { 'X-Forwarded-Proto': proto, 'X-Forwarded-For': '203.0.113.5', 'Content-Type': 'application/json' },
      });
    const plain = await via('http');
    expect(plain.status).toBe(302);
    expect(plain.headers.get('location')).toBe('https://fieldstack.example.test/some/page?x=1');
    const post = await via('http', { method: 'POST', body: '{}' }, '/auth/login');
    expect(post.status).toBe(403);
    expect(await post.json()).toMatchObject({ code: 'HTTPS_REQUIRED' });
    expect((await via('https', {}, '/setup/status')).headers.get('strict-transport-security')).toMatch(/^max-age=\d+$/);
    // 상태 검사와 서버 컴퓨터에서 바로 연 localhost는 그대로
    expect((await via('http', {}, '/health')).status).toBe(200);
    expect((await fetch(`${s.url}/setup/status`)).status).toBe(200);
  });

  it('LOG_LEVEL=warn이면 info 로그를 남기지 않는다', () => {
    const lines: string[] = [];
    const original = { log: console.log, warn: console.warn, level: process.env['LOG_LEVEL'] };
    console.log = (m: string) => void lines.push(m);
    console.warn = (m: string) => void lines.push(m);
    try {
      process.env['LOG_LEVEL'] = 'warn';
      log.info('t', 'info-line');
      log.warn('t', 'warn-line');
      process.env['LOG_LEVEL'] = 'info';
      log.info('t', 'info-again');
    } finally {
      console.log = original.log;
      console.warn = original.warn;
      if (original.level === undefined) delete process.env['LOG_LEVEL'];
      else process.env['LOG_LEVEL'] = original.level;
    }
    expect(lines.join('\n')).not.toContain('info-line');
    expect(lines.join('\n')).toContain('warn-line');
    expect(lines.join('\n')).toContain('info-again');
  });
});
