import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { main } from './cli/fieldstack';
import { compareVersions, readAppVersion, satisfiesVersion } from './version';

const ROOT = path.resolve(__dirname, '..', '..', '..');
const readJson = (file: string) => JSON.parse(fs.readFileSync(file, 'utf-8')) as { version: string };

interface VersionScript {
  findProblems(root?: string): string[];
  setVersion(version: string, root?: string): void;
}

async function versionScript(): Promise<VersionScript> {
  const loaded = (await import(path.join(ROOT, 'scripts', 'version.js'))) as VersionScript & { default?: VersionScript };
  return loaded.default ?? loaded;
}

describe('버전 순서', () => {
  it('alpha < beta < rc < 정식, 꼬리표 번호는 숫자로 비교', () => {
    const order = ['0.2.9', '0.3.0-alpha.1', '0.3.0-alpha.2', '0.3.0-beta.1', '0.3.0-beta.2', '0.3.0-beta.10', '0.3.0-rc.1', '0.3.0', '0.3.1-alpha.1', '0.3.1', '0.10.0', '1.0.0'];
    for (let i = 0; i < order.length; i++) {
      for (let j = 0; j < order.length; j++) {
        expect(compareVersions(order[i]!, order[j]!), `${order[i]} ? ${order[j]}`).toBe(Math.sign(i - j));
      }
    }
  });

  it('버전 모양이 아니면 비교하지 않는다', () => {
    for (const bad of ['', '?', 'latest', '0.3', '0.3.0.1']) {
      expect(compareVersions(bad, '0.3.0')).toBeNull();
      expect(compareVersions('0.3.0', bad)).toBeNull();
    }
  });
});

describe('버전 범위', () => {
  it('>=0.3.0은 베타를 포함하지 않는다', () => {
    for (const v of ['0.2.9', '0.3.0-alpha.1', '0.3.0-beta.1', '0.3.0-rc.1', '0.4.0-beta.1']) expect(satisfiesVersion(v, '>=0.3.0'), v).toBe(false);
    for (const v of ['0.3.0', '0.3.1', '0.4.0', '1.0.0']) expect(satisfiesVersion(v, '>=0.3.0'), v).toBe(true);
  });

  it('>=0.3.0-beta.1은 그 번호의 베타부터 포함한다 (다음 번호의 베타는 따로 적어야 함)', () => {
    for (const v of ['0.3.0-beta.1', '0.3.0-beta.2', '0.3.0-rc.1', '0.3.0', '0.4.0']) expect(satisfiesVersion(v, '>=0.3.0-beta.1'), v).toBe(true);
    for (const v of ['0.3.0-alpha.9', '0.4.0-beta.1']) expect(satisfiesVersion(v, '>=0.3.0-beta.1'), v).toBe(false);
    expect(satisfiesVersion('0.4.0-beta.1', '>=0.3.0-beta.1 || >=0.4.0-beta.1')).toBe(true);
  });

  it('잘못된 범위·버전은 맞지 않는 것으로', () => {
    expect(satisfiesVersion('0.3.0', '아무 말')).toBe(false);
    expect(satisfiesVersion('?', '>=0.3.0')).toBe(false);
  });
});

describe('버전의 원본은 루트 package.json 하나', () => {
  let dir: string | null = null;
  afterEach(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    dir = null;
  });

  it('모든 패키지가 루트와 같고, 서버가 읽는 값도 같다', async () => {
    expect((await versionScript()).findProblems()).toEqual([]);
    expect(readAppVersion()).toBe(readJson(path.join(ROOT, 'package.json')).version);
    expect(readAppVersion()).not.toBe('0.0.0');
  });

  it('version:set은 모든 패키지의 버전 줄만 바꾸고, 규칙에 없는 모양은 거절한다', async () => {
    const { findProblems, setVersion } = await versionScript();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-version-'));
    dir = root;
    const files = ['package.json', 'apps/api/package.json', 'packages/core/package.json'].map((f) => path.join(root, f));
    const text = (v: string) => `{\n  "name": "x",\n  "version": "${v}",\n  "dependencies": {\n    "version": "9.9.9"\n  }\n}\n`;
    files.forEach((f, i) => {
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, text(`0.1.${i}`));
    });
    expect(findProblems(root)).toHaveLength(2);

    setVersion('0.3.0-beta.1', root);
    expect(findProblems(root)).toEqual([]);
    for (const f of files) expect(fs.readFileSync(f, 'utf-8')).toBe(text('0.3.0-beta.1'));

    for (const bad of ['v0.3.0', '0.3', '0.3.0-beta', '0.3.0-nightly.1', '0.03.0', '']) expect(() => setVersion(bad, root), bad).toThrow();
    for (const f of files) expect(readJson(f).version).toBe('0.3.0-beta.1');
  });
});

describe('fieldstack --version', () => {
  it('설정이나 데이터 폴더를 보지 않고 버전만 보여 준다', async () => {
    const out = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      for (const flag of ['--version', '-v']) {
        expect(await main([flag], { PORT: '잘못된 값' })).toBe(0);
        expect(out).toHaveBeenLastCalledWith(`Fieldstack ${readAppVersion()}`);
      }
    } finally {
      out.mockRestore();
    }
  });
});
