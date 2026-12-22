import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { checkDataDirWritable, dataDirFailure, detectRuntimeKind, type DataDirCheck } from './data-dir-check';
import { resolveDataPaths } from './data-paths';

// 시작할 때 데이터 폴더 쓰기 확인 (단계 10): 실제로 파일을 만들고 지워 보고, 못 쓰면 이유·할 일.

let tmp: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-datadir-'));
});

afterEach(() => {
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(path.join(tmp, 'data'), 0o755);
    } catch {
      // 없으면 그만
    }
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

function pathsFor(root: string) {
  return resolveDataPaths({ env: { FIELDSTACK_DATA_DIR: root }, cwd: tmp, projectRoot: path.join(tmp, 'app'), home: path.join(tmp, 'home') });
}

describe('데이터 폴더 쓰기 확인', () => {
  it('쓸 수 있으면 통과하고, 시험 파일을 남기지 않는다 (없는 폴더는 만든다)', () => {
    const root = path.join(tmp, 'data');
    const check = checkDataDirWritable(pathsFor(root));
    expect(check.writable).toBe(true);
    expect(check.problems).toEqual([]);
    expect(fs.readdirSync(root)).toEqual([]);
  });

  it('데이터 폴더 자리에 파일이 있으면 못 씀 — 이유와 할 일', () => {
    const root = path.join(tmp, 'data');
    fs.writeFileSync(root, 'not a dir');
    const check = checkDataDirWritable(pathsFor(root));
    expect(check.writable).toBe(false);
    const f = dataDirFailure(check);
    expect(f.code).toBe('DATA_DIR_NOT_WRITABLE');
    expect(f.retryable).toBe(true);
    expect(f.detail).toContain(root);
    expect(f.hint).toContain('FIELDSTACK_DATA_DIR');
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('권한 없는 폴더(0555)는 EACCES로 알아챈다', () => {
    const root = path.join(tmp, 'data');
    fs.mkdirSync(root);
    fs.chmodSync(root, 0o555);
    const check = checkDataDirWritable(pathsFor(root));
    expect(check.writable).toBe(false);
    expect(check.problems[0]?.code).toBe('EACCES');
  });

  it('권한 오류 안내는 실행 방식에 맞춘다 (Railway·컨테이너·systemd·직접)', () => {
    const check: DataDirCheck = { root: '/data', writable: false, problems: [{ path: '/data', code: 'EACCES' }], checkedAt: '' };
    const user = { name: 'node', uid: 1000, gid: 1000, isRoot: false };
    const railway = dataDirFailure(check, { user, runtime: { kind: 'container', reason: '', platform: 'railway' } });
    expect(railway.hint).toContain('RAILWAY_RUN_UID=0');
    expect(railway.hint).toContain('uid 1000');
    const docker = dataDirFailure(check, { user, runtime: { kind: 'container', reason: '', platform: null } });
    expect(docker.hint).toContain('chown -R 1000:1000');
    const systemd = dataDirFailure(check, { user, runtime: { kind: 'systemd', reason: '', platform: null } });
    expect(systemd.hint).toContain('fieldstack:fieldstack');
    const direct = dataDirFailure(check, { user, runtime: { kind: 'direct', reason: '', platform: null } });
    expect(direct.hint).toContain('FIELDSTACK_DATA_DIR');
    const rofs = dataDirFailure({ ...check, problems: [{ path: '/data', code: 'EROFS' }] }, { user, runtime: { kind: 'direct', reason: '', platform: null } });
    expect(rofs.hint).toContain('읽기 전용');
  });

  it('실행 방식 알아보기', () => {
    expect(detectRuntimeKind({ FIELDSTACK_RUNTIME: 'container' }).kind).toBe('container');
    expect(detectRuntimeKind({ FIELDSTACK_RUNTIME: 'container', RAILWAY_ENVIRONMENT_NAME: 'production' }).platform).toBe('railway');
    if (!fs.existsSync('/.dockerenv')) {
      expect(detectRuntimeKind({ INVOCATION_ID: 'abc' }).kind).toBe('systemd');
      expect(detectRuntimeKind({}).kind).toBe('direct');
    }
  });
});
