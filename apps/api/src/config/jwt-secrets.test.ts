import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { parseJwtKeyFile, resolveJwtSecrets } from './jwt-secrets';
import { loadSettings } from './settings';

// 로그인 토큰 서명 키: 환경변수 → 데이터 폴더의 jwt.key(없으면 만듦)

let tmp: string;
const HEX = /^[0-9a-f]{64}$/;
const LONG = 'fake-env-secret-fake-env-secret-0001';

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-jwtkey-'));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function load(env: NodeJS.ProcessEnv = {}) {
  return loadSettings({ env: { FIELDSTACK_DATA_DIR: tmp, ...env }, cwd: tmp, projectRoot: tmp, home: tmp });
}
const keyFile = () => path.join(tmp, 'jwt.key');

describe('JWT 비밀값', () => {
  it('환경변수가 없으면 무작위로 만들어 데이터 폴더에 두고, 다음에도 같은 값을 쓴다', () => {
    const first = resolveJwtSecrets(load());
    expect(first.access).toMatch(HEX);
    expect(first.refresh).toMatch(HEX);
    expect(first.access).not.toBe(first.refresh);
    expect(parseJwtKeyFile(fs.readFileSync(keyFile(), 'utf-8'))).toEqual(first);
    if (process.platform !== 'win32') expect(fs.statSync(keyFile()).mode & 0o777).toBe(0o600);
    expect(resolveJwtSecrets(load({ JWT_SECRET: '' }))).toEqual(first); // 빈 값은 정하지 않은 것
  });

  it('둘 다 환경변수로 정했으면 그 값을 쓰고 파일을 만들지 않는다', () => {
    const env = { JWT_SECRET: LONG, JWT_REFRESH_SECRET: `${LONG}-r` };
    expect(resolveJwtSecrets(load(env))).toEqual({ access: LONG, refresh: `${LONG}-r` });
    expect(fs.existsSync(keyFile())).toBe(false);
  });

  it('하나만 정했으면 나머지만 파일에서', () => {
    const made = resolveJwtSecrets(load({ JWT_SECRET: LONG }));
    expect(made.access).toBe(LONG);
    expect(made.refresh).toMatch(HEX);
    expect(resolveJwtSecrets(load({ JWT_SECRET: LONG }))).toEqual(made);
  });

  it('모양이 깨진 파일은 새로 만든다', () => {
    fs.writeFileSync(keyFile(), 'JWT_SECRET=abc\n');
    const made = resolveJwtSecrets(load());
    expect(made.access).toMatch(HEX);
    expect(resolveJwtSecrets(load())).toEqual(made);
  });
});
