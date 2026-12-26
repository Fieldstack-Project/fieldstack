import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { resolveDataPaths } from './data-paths';
import {
  DEFAULT_HOST,
  DEFAULT_PORT,
  SettingsError,
  applySettingsToEnv,
  describeSettings,
  getSettings,
  initSettings,
  loadSettings,
  reloadSettings,
  resetSettingsForTest,
} from './settings';

let tmp: string;
let dataDir: string;
let cwd: string;
let projectRoot: string;
let home: string;

function writeJson(file: string, value: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value), 'utf-8');
}

function load(env: NodeJS.ProcessEnv = {}) {
  return loadSettings({ env: { FIELDSTACK_DATA_DIR: dataDir, ...env }, cwd, projectRoot, home });
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-settings-'));
  dataDir = path.join(tmp, 'data');
  cwd = path.join(tmp, 'app', 'apps', 'api');
  projectRoot = path.join(tmp, 'app');
  home = path.join(tmp, 'home');
  fs.mkdirSync(cwd, { recursive: true });
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('기본값', () => {
  it('서버 기본 주소는 127.0.0.1, 포트는 3000', () => {
    const s = load();
    expect(DEFAULT_HOST).toBe('127.0.0.1');
    expect(s.host).toMatchObject({ value: '127.0.0.1', source: 'default' });
    expect(s.port).toMatchObject({ value: DEFAULT_PORT, source: 'default' });
    expect(s.dbProvider).toMatchObject({ value: 'postgres', source: 'default' });
  });

  it('데이터 루트 기본값은 사용자 홈의 .fieldstack', () => {
    const s = loadSettings({ env: {}, cwd, projectRoot, home });
    expect(s.dataDir).toMatchObject({ value: path.join(home, '.fieldstack'), source: 'default' });
  });

  it('FIELDSTACK_DATA_DIR로 데이터 루트를 바꾸면 모든 경로가 그 아래', () => {
    const s = load();
    expect(s.dataDir).toMatchObject({ value: dataDir, source: 'env' });
    for (const p of [
      s.paths.lockFile,
      s.paths.configFile,
      s.paths.tunnelConfigFile,
      s.paths.defaultSqliteFile,
      s.paths.uploadsDir,
      s.paths.modulesDir,
      s.sqlitePath.value,
    ]) {
      expect(path.relative(dataDir, p).startsWith('..')).toBe(false);
    }
  });
});

describe('우선순위: 환경변수 > 설정 파일 > 기본값', () => {
  beforeEach(() => {
    writeJson(path.join(dataDir, 'fieldstack.config.json'), {
      db: { provider: 'sqlite', sqlitePath: 'db/from-file.db', url: 'postgres://f:filepw@file-host/db' },
      server: { host: '0.0.0.0', port: 4300 },
    });
  });

  it('설정 파일 값이 기본값보다 우선', () => {
    const s = load();
    expect(s.configFile.location).toBe('data-dir');
    expect(s.host).toMatchObject({ value: '0.0.0.0', source: 'file' });
    expect(s.port).toMatchObject({ value: 4300, source: 'file' });
    expect(s.dbProvider).toMatchObject({ value: 'sqlite', source: 'file' });
    expect(s.sqlitePath).toMatchObject({ value: path.join(dataDir, 'db', 'from-file.db'), source: 'file' });
  });

  it('환경변수가 설정 파일보다 우선', () => {
    const s = load({
      FIELDSTACK_HOST: '100.64.0.10',
      PORT: '4400',
      DB_PROVIDER: 'postgres',
      DATABASE_URL: 'postgres://e:envpw@env-host/db',
    });
    expect(s.host).toMatchObject({ value: '100.64.0.10', source: 'env' });
    expect(s.port).toMatchObject({ value: 4400, source: 'env' });
    expect(s.dbProvider).toMatchObject({ value: 'postgres', source: 'env' });
    expect(s.databaseUrl).toMatchObject({ value: 'postgres://e:envpw@env-host/db', source: 'env' });
  });

  it('빈 환경변수는 지정 안 한 것으로 본다', () => {
    const s = load({ FIELDSTACK_HOST: '  ', PORT: '' });
    expect(s.host.source).toBe('file');
    expect(s.port.source).toBe('file');
  });

  it('applySettingsToEnv는 정해진 값을 env에 넣는다 (core의 getDb용)', () => {
    const env: NodeJS.ProcessEnv = { FIELDSTACK_DATA_DIR: dataDir };
    applySettingsToEnv(loadSettings({ env, cwd, projectRoot, home }), env);
    expect(env['DB_PROVIDER']).toBe('sqlite');
    expect(env['SQLITE_PATH']).toBe(path.join(dataDir, 'db', 'from-file.db'));
    expect(env['FIELDSTACK_HOST']).toBe('0.0.0.0');
    expect(env['PORT']).toBe('4300');
  });
});

describe('잘못된 값', () => {
  it('잘못된 환경변수는 SettingsError', () => {
    expect(() => load({ PORT: 'abc' })).toThrow(SettingsError);
    expect(() => load({ PORT: '70000' })).toThrow(SettingsError);
    expect(() => load({ FIELDSTACK_HOST: 'a b' })).toThrow(SettingsError);
    expect(() => load({ DB_PROVIDER: 'mysql' })).toThrow(SettingsError);
  });

  it('읽을 수 없는 설정 파일은 무시하고 이유를 남긴다', () => {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'fieldstack.config.json'), '{ not json', 'utf-8');
    const s = load();
    expect(s.configFile.error).toBeTruthy();
    expect(s.host.source).toBe('default');
  });
});

describe('예전 위치 설정 파일', () => {
  it('데이터 루트에 없으면 저장소 루트의 예전 파일을 읽기만 한다', () => {
    const legacy = path.join(projectRoot, 'fieldstack.config.json');
    writeJson(legacy, { db: { provider: 'sqlite', sqlitePath: './data/database.db' } });
    // 예전 SQLite 파일 (예전 기준: 실행 폴더)
    const legacyDb = path.join(cwd, 'data', 'database.db');
    fs.mkdirSync(path.dirname(legacyDb), { recursive: true });
    fs.writeFileSync(legacyDb, 'legacy-db');
    const before = fs.readFileSync(legacy, 'utf-8');

    const s = load();
    expect(s.configFile).toMatchObject({ path: legacy, location: 'legacy' });
    expect(s.dbProvider.value).toBe('sqlite');
    // 새 위치에 DB가 없으므로 예전 DB를 그대로 쓴다 (빈 DB로 새로 시작하지 않음)
    expect(s.sqlitePath.value).toBe(legacyDb);
    expect(s.sqliteLocation).toBe('legacy');
    expect(fs.readFileSync(legacy, 'utf-8')).toBe(before);
    expect(fs.existsSync(dataDir)).toBe(false);
  });

  it('데이터 루트에 설정 파일이 있으면 그것을 쓴다', () => {
    writeJson(path.join(projectRoot, 'fieldstack.config.json'), { db: { provider: 'sqlite' } });
    writeJson(path.join(dataDir, 'fieldstack.config.json'), { db: { provider: 'postgres' } });
    const s = load();
    expect(s.configFile.location).toBe('data-dir');
    expect(s.dbProvider.value).toBe('postgres');
  });
});

describe('출처 보기', () => {
  it('비밀값을 가리고 출처를 보여 준다', () => {
    const env = {
      FIELDSTACK_DATA_DIR: dataDir,
      DATABASE_URL: 'postgres://user:fake-password@db-host:5432/fs',
      FIELDSTACK_SECRET_KEY: 'fake-encryption-key',
      JWT_SECRET: 'fake-secret-fake-secret-fake-secret-000',
    };
    const s = loadSettings({ env, cwd, projectRoot, home });
    const rows = describeSettings(s, env);
    const byKey = Object.fromEntries(rows.map((r) => [r.key, r]));
    expect(byKey['host']).toMatchObject({ value: '127.0.0.1', source: 'default', envName: 'FIELDSTACK_HOST' });
    expect(byKey['dataDir']).toMatchObject({ value: dataDir, source: 'env' });
    expect(byKey['databaseUrl']?.value).not.toContain('fake-password');
    expect(byKey['databaseUrl']?.source).toBe('env');
    expect(byKey['JWT_SECRET']).toMatchObject({ value: '(설정됨)', source: 'env' });
    // 예전 이름으로 준 값은 실제로 쓴 이름을 보여 준다
    expect(byKey['ENCRYPTION_KEY']).toMatchObject({ value: '(설정됨)', source: 'env', envName: 'FIELDSTACK_SECRET_KEY' });
    expect(JSON.stringify(rows)).not.toContain('fake-secret');
    expect(JSON.stringify(rows)).not.toContain('fake-encryption-key');
  });
});

describe('켜기 전 기본값 (.env 목록)', () => {
  it('아무것도 정하지 않았을 때', () => {
    const s = load();
    expect(s.timezone.value).toBeUndefined();
    expect(s.defaultLanguage).toMatchObject({ value: 'en', source: 'default' });
    expect(s.logLevel).toMatchObject({ value: 'info', source: 'default' });
    expect(s.appUrl.value).toBeUndefined();
    expect(s.allowedOrigins.value).toEqual([]);
    expect(s.forceHttps.value).toBe(false);
    expect(s.sessionDuration.value).toBe(24 * 3600);
    expect(s.sessionDurationRemember.value).toBe(30 * 24 * 3600);
    expect(s.jwtSecret.value).toBeUndefined();
    expect(s.notices).toEqual([]);
  });

  it('정한 값을 읽는다', () => {
    const s = load({
      TZ: 'Asia/Seoul',
      DEFAULT_LANGUAGE: 'ko',
      LOG_LEVEL: 'WARN',
      APP_URL: 'https://fieldstack.example.test',
      ALLOWED_ORIGINS: 'https://a.example.test, https://b.example.test:8443/',
      FORCE_HTTPS: 'on',
      TRUST_PROXY: 'on',
      SESSION_DURATION: '90m',
      SESSION_DURATION_REMEMBER: '7d',
    });
    expect(s.timezone).toMatchObject({ value: 'Asia/Seoul', source: 'env' });
    expect(s.defaultLanguage.value).toBe('ko');
    expect(s.logLevel.value).toBe('warn');
    expect(s.appUrl).toMatchObject({ value: 'https://fieldstack.example.test', envName: 'APP_URL' });
    expect(s.allowedOrigins.value).toEqual(['https://a.example.test', 'https://b.example.test:8443']);
    expect(s.forceHttps.value).toBe(true);
    expect(s.sessionDuration.value).toBe(90 * 60);
    expect(s.sessionDurationRemember.value).toBe(7 * 24 * 3600);
    expect(s.notices).toEqual([]);
  });

  it('다른 프로그램도 쓰는 이름(TZ·DEFAULT_LANGUAGE·LOG_LEVEL)은 모르는 값이어도 켜고 안내한다', () => {
    const s = load({ TZ: 'Nowhere/City', DEFAULT_LANGUAGE: 'fr', LOG_LEVEL: 'loud' });
    expect(s.timezone.value).toBeUndefined();
    expect(s.defaultLanguage.value).toBe('en');
    expect(s.logLevel.value).toBe('info');
    expect(s.notices).toHaveLength(3);
  });

  it('잘못 적으면 위험하거나 뜻이 달라지는 값은 시작하지 않는다', () => {
    for (const env of [
      { APP_URL: 'not a url' },
      { ALLOWED_ORIGINS: '*' },
      { ALLOWED_ORIGINS: 'https://a.example.test/path' },
      { FORCE_HTTPS: 'maybe', TRUST_PROXY: 'on' },
      { FORCE_HTTPS: 'on' }, // 프록시를 믿지 않으면 끝없이 돌려보내게 됨
      { SESSION_DURATION: '1m' },
      { SESSION_DURATION: 'forever' },
      { SESSION_DURATION_REMEMBER: '400d' },
    ]) {
      expect(() => load(env), JSON.stringify(env)).toThrow(SettingsError);
    }
  });
});

describe('예전 환경변수 이름', () => {
  it('그대로 읽고, 안내를 하나씩 남긴다 (비밀값은 안내에 없음)', () => {
    const s = load({
      PUBLIC_URL: 'https://old.example.test',
      FIELDSTACK_TRUST_PROXY: 'on',
      FIELDSTACK_SECRET_KEY: 'fake-old-encryption-key',
    });
    expect(s.appUrl).toMatchObject({ value: 'https://old.example.test', source: 'env', envName: 'PUBLIC_URL' });
    expect(s.trustProxy.source).toBe('env');
    expect(s.notices).toHaveLength(3);
    for (const name of ['APP_URL', 'TRUST_PROXY', 'ENCRYPTION_KEY']) expect(s.notices.join('\n')).toContain(name);
    expect(s.notices.join('\n')).not.toContain('fake-old-encryption-key');
  });

  it('둘 다 있으면 새 이름이 먼저, 새 이름이 비어 있으면 예전 이름', () => {
    const both = load({ APP_URL: 'https://new.example.test', PUBLIC_URL: 'https://old.example.test' });
    expect(both.appUrl.value).toBe('https://new.example.test');
    expect(both.notices).toHaveLength(1);
    expect(load({ APP_URL: '', PUBLIC_URL: 'https://old.example.test' }).appUrl.value).toBe('https://old.example.test');
    expect(load({ TRUST_PROXY: 'off', FIELDSTACK_TRUST_PROXY: 'on' }).trustProxy.value).toBe(false);
  });

  it('HOST는 읽지 않는다 (셸이 컴퓨터 이름을 넣어 두는 이름이라)', () => {
    expect(load({ HOST: '0.0.0.0' }).host).toMatchObject({ value: '127.0.0.1', source: 'default' });
  });
});

describe('resolveDataPaths', () => {
  it('상대 경로 FIELDSTACK_DATA_DIR는 실행 폴더 기준', () => {
    const p = resolveDataPaths({ env: { FIELDSTACK_DATA_DIR: 'mydata' }, cwd, projectRoot, home });
    expect(p.root).toBe(path.join(cwd, 'mydata'));
  });
});

describe('설정 다시 읽기 (재시작 없는 모드 전환)', () => {
  afterEach(() => resetSettingsForTest());

  it('설치 마법사가 쓴 설정 파일을 다시 읽고, 시작 때 넣어 둔 값이 환경변수처럼 앞서지 않는다', () => {
    const env: NodeJS.ProcessEnv = { FIELDSTACK_DATA_DIR: dataDir };
    initSettings({ env, cwd, projectRoot, home });
    expect(getSettings().databaseUrl.value).toBeUndefined();
    expect(env['DB_PROVIDER']).toBe('postgres'); // 기본값이 env에 들어감

    writeJson(path.join(dataDir, 'fieldstack.config.json'), {
      db: { provider: 'sqlite', sqlitePath: 'db/x.db' },
    });
    const s = reloadSettings();
    expect(s.dbProvider).toMatchObject({ value: 'sqlite', source: 'file' });
    expect(s.sqlitePath.source).toBe('file');
    expect(env['DB_PROVIDER']).toBe('sqlite');

    // 설정 파일이 지워지면(완전 초기화) 기본값으로
    fs.unlinkSync(path.join(dataDir, 'fieldstack.config.json'));
    expect(reloadSettings().dbProvider).toMatchObject({ value: 'postgres', source: 'default' });
  });

  it('원래 환경변수는 다시 읽어도 그대로 앞선다', () => {
    const env: NodeJS.ProcessEnv = { FIELDSTACK_DATA_DIR: dataDir, DATABASE_URL: 'postgres://e:fake@h/db' };
    initSettings({ env, cwd, projectRoot, home });
    writeJson(path.join(dataDir, 'fieldstack.config.json'), { db: { provider: 'postgres', url: 'postgres://f:fake@h/db' } });
    const s = reloadSettings();
    expect(s.databaseUrl).toMatchObject({ value: 'postgres://e:fake@h/db', source: 'env' });
  });
});

describe('trust proxy·DB 자동 준비 (단계 5)', () => {
  it('기본값: trust proxy 꺼짐, DB 자동 준비 켜짐', () => {
    const s = load();
    expect(s.trustProxy).toMatchObject({ value: false, source: 'default' });
    expect(s.dbAutoSetup).toMatchObject({ value: true, source: 'default' });
  });

  it('on·off·주소 목록을 읽고, 숫자 단계나 이상한 값은 시작하지 않는다', () => {
    expect(load({ FIELDSTACK_TRUST_PROXY: 'on' }).trustProxy).toMatchObject({
      value: ['loopback', 'linklocal', 'uniquelocal'],
      source: 'env',
    });
    expect(load({ FIELDSTACK_TRUST_PROXY: 'off' }).trustProxy.value).toBe(false);
    expect(load({ FIELDSTACK_TRUST_PROXY: '127.0.0.1, 172.16.0.0/12, Loopback, ::1' }).trustProxy.value).toEqual([
      '127.0.0.1',
      '172.16.0.0/12',
      'loopback',
      '::1',
    ]);
    expect(() => load({ FIELDSTACK_TRUST_PROXY: '1' })).not.toThrow(); // 1 = on
    expect(() => load({ FIELDSTACK_TRUST_PROXY: '2' })).toThrow(SettingsError);
    expect(() => load({ FIELDSTACK_TRUST_PROXY: 'example.com' })).toThrow(SettingsError);
    expect(() => load({ FIELDSTACK_TRUST_PROXY: '10.0.0.0/99' })).toThrow(SettingsError);
    expect(load({ FIELDSTACK_DB_AUTO_SETUP: 'off' }).dbAutoSetup).toMatchObject({ value: false, source: 'env' });
    expect(() => load({ FIELDSTACK_DB_AUTO_SETUP: 'maybe' })).toThrow(SettingsError);
  });

  it('설정 파일의 server.trustProxy도 읽는다 (환경변수가 앞섬)', () => {
    writeJson(path.join(dataDir, 'fieldstack.config.json'), { server: { trustProxy: true } });
    expect(load().trustProxy).toMatchObject({ value: ['loopback', 'linklocal', 'uniquelocal'], source: 'file' });
    expect(load({ FIELDSTACK_TRUST_PROXY: 'off' }).trustProxy).toMatchObject({ value: false, source: 'env' });
  });
});
