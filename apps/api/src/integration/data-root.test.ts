import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { initSettings, resetSettingsForTest } from '../config/settings';
import {
  clearConfig,
  clearInstalled,
  getInstallState,
  getLegacyData,
  markInstalled,
  readConfig,
  writeConfig,
} from '../setup/mode';
import { tunnelManager } from '../tunnel/cloudflare-tunnel';

// 데이터 루트 경로만 바꿔도 앱이 그 아래에만 쓰는지, 실행 폴더를 지우고 다시 배치해도
// 데이터가 남는지, 예전 위치 파일을 건드리지 않는지 확인한다 (모두 임시 폴더 안에서).

let tmp: string;
let dataDir: string;
let appDir: string; // 실행 폴더(저장소·배포본) 역할
let cwd: string;

/** 폴더 안 모든 파일의 상대 경로 → 내용 해시 */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!fs.existsSync(dir)) return out;
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full);
      else out[path.relative(dir, full)] = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
    }
  };
  walk(dir);
  return out;
}

function boot(env: NodeJS.ProcessEnv = {}) {
  resetSettingsForTest();
  return initSettings({
    env: { FIELDSTACK_DATA_DIR: dataDir, ...env },
    cwd,
    projectRoot: appDir,
    home: path.join(tmp, 'home'),
  });
}

function makeAppDir() {
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(path.join(appDir, 'package.json'), '{"name":"fake-app"}');
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-dataroot-'));
  dataDir = path.join(tmp, 'data');
  appDir = path.join(tmp, 'app');
  cwd = path.join(appDir, 'apps', 'api');
  makeAppDir();
});

afterEach(() => {
  resetSettingsForTest();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('데이터 루트', () => {
  it('설치 표시·설정·터널 설정·SQLite를 데이터 루트 아래에만 쓴다', async () => {
    const settings = boot({ DB_PROVIDER: 'sqlite' });
    const appBefore = snapshot(appDir);

    expect(getInstallState()).toMatchObject({ installed: false, location: null });
    writeConfig({ db: { provider: 'sqlite', sqlitePath: 'db/fieldstack.db' }, installedAt: 'now' });
    markInstalled();
    tunnelManager.setConfig({ mode: 'quick', token: '' });

    const { SqliteProvider } = await import('@fieldstack/core');
    const db = new SqliteProvider({ connectionString: settings.sqlitePath.value });
    await db.connect();
    await db.query('CREATE TABLE t (v TEXT)');
    await db.disconnect();

    // 실행 폴더는 그대로, 새 파일은 모두 데이터 루트 아래
    expect(snapshot(appDir)).toEqual(appBefore);
    const files = Object.keys(snapshot(dataDir)).map((f) => f.split(path.sep).join('/'));
    expect(files).toEqual(
      expect.arrayContaining(['installed.lock', 'fieldstack.config.json', 'tunnel.config.json', 'db/fieldstack.db']),
    );
    expect(getInstallState()).toMatchObject({ installed: true, location: 'data-dir' });
  });

  it('실행 폴더를 지우고 다시 배치해도 설치 상태와 설정이 남는다', () => {
    boot();
    writeConfig({ db: { provider: 'postgres', url: 'postgres://u:fake@localhost/fs' }, installedAt: 'now' });
    markInstalled();

    fs.rmSync(appDir, { recursive: true, force: true });
    makeAppDir();

    boot();
    expect(getInstallState()).toMatchObject({ installed: true, location: 'data-dir' });
    expect(readConfig()?.db.provider).toBe('postgres');
  });

  it('데이터 루트를 다른 곳으로 바꾸면 새 설치로 본다 (예전 데이터 루트는 그대로)', () => {
    boot();
    markInstalled();
    const first = snapshot(dataDir);

    const other = path.join(tmp, 'other-data');
    resetSettingsForTest();
    initSettings({ env: { FIELDSTACK_DATA_DIR: other }, cwd, projectRoot: appDir, home: tmp });
    expect(getInstallState().installed).toBe(false);
    markInstalled();
    expect(fs.existsSync(path.join(other, 'installed.lock'))).toBe(true);
    expect(snapshot(dataDir)).toEqual(first);
  });

  it('설치 마법사는 사람이 넣은 server 설정을 지우지 않고, 완전 초기화도 그 설정은 남긴다', () => {
    boot();
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(
      path.join(dataDir, 'fieldstack.config.json'),
      JSON.stringify({ server: { host: '0.0.0.0' } }),
    );
    writeConfig({ db: { provider: 'sqlite' }, installedAt: 'now' });
    const written = JSON.parse(fs.readFileSync(path.join(dataDir, 'fieldstack.config.json'), 'utf-8'));
    expect(written).toMatchObject({ server: { host: '0.0.0.0' }, db: { provider: 'sqlite' } });

    clearConfig();
    const after = JSON.parse(fs.readFileSync(path.join(dataDir, 'fieldstack.config.json'), 'utf-8'));
    expect(after).toEqual({ server: { host: '0.0.0.0' } });
  });
});

describe('예전 위치(실행 폴더 루트)의 데이터', () => {
  function writeLegacy() {
    fs.writeFileSync(path.join(appDir, 'installed.lock'), 'legacy-lock');
    fs.writeFileSync(
      path.join(appDir, 'fieldstack.config.json'),
      JSON.stringify({ db: { provider: 'postgres', url: 'postgres://u:fake@localhost/old' }, installedAt: 'old' }),
    );
    fs.writeFileSync(path.join(cwd, 'tunnel.config.json'), JSON.stringify({ mode: 'named', token: 'fake-token' }));
    fs.mkdirSync(path.join(cwd, 'data', 'ledger', 'receipts'), { recursive: true });
    fs.writeFileSync(path.join(cwd, 'data', 'ledger', 'receipts', 'old.jpg'), 'old-receipt');
  }

  it('설치됨으로 알아보고, 설정을 읽고, 아무것도 옮기거나 지우거나 덮어쓰지 않는다', () => {
    writeLegacy();
    const before = snapshot(appDir);
    boot();

    expect(getInstallState()).toMatchObject({ installed: true, location: 'legacy' });
    expect(readConfig()?.db.url).toBe('postgres://u:fake@localhost/old');
    expect(tunnelManager.getConfig()).toEqual({ mode: 'named', token: 'fake-token' });
    expect(getLegacyData().map((f) => f.kind).sort()).toEqual(['config', 'lock', 'receipts', 'tunnel-config']);

    // 저장은 데이터 루트에만
    tunnelManager.setConfig({ mode: 'quick', token: '' });
    clearInstalled();
    clearConfig();
    expect(snapshot(appDir)).toEqual(before);
    expect(getInstallState()).toMatchObject({ installed: true, location: 'legacy' });
  });
});
