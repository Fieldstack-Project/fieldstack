import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { readTarGz, sha256, TarFormatError, TarGzWriter } from './tar';

// ── 백업 묶음 형식 (ustar + 긴 이름 PAX, gzip) ─────────────────────

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-tar-'));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe('tar.gz', () => {
  it('쓴 그대로 읽힌다 (긴 한글 이름·빈 파일·큰 파일), 해시가 같다', async () => {
    const file = path.join(tmp, 'a.tar.gz');
    const items: [string, Buffer][] = [
      ['fieldstack-backup.json', Buffer.from('{}')],
      ['empty', Buffer.alloc(0)],
      [`files/nas-1/${'긴폴더이름/'.repeat(12)}영수증.jpg`, crypto.randomBytes(3000)],
      ['big.bin', crypto.randomBytes(3 * 1024 * 1024 + 7)],
    ];
    const w = TarGzWriter.open(file);
    for (const [n, d] of items) expect((await w.add(n, d)).sha256).toBe(sha256(d));
    await w.finish();
    const got: [string, string][] = [];
    await readTarGz(file, async ({ path: p, data }) => {
      got.push([p, sha256(data)]);
    });
    expect(got).toEqual(items.map(([n, d]) => [n, sha256(d)]));
    // 이미 있는 파일에는 쓰지 않는다
    expect(() => TarGzWriter.open(file)).toThrow();
  });

  it('잘린 파일·깨진 파일은 오류', async () => {
    const file = path.join(tmp, 'b.tar.gz');
    const w = TarGzWriter.open(file);
    await w.add('x', crypto.randomBytes(100_000));
    await w.finish();
    const bytes = fs.readFileSync(file);
    const cut = path.join(tmp, 'cut.tar.gz');
    fs.writeFileSync(cut, bytes.subarray(0, Math.floor(bytes.length / 2)));
    await expect(readTarGz(cut, async () => undefined)).rejects.toBeTruthy();
    const flipped = Buffer.from(bytes);
    flipped[20] = flipped[20]! ^ 0xff;
    const bad = path.join(tmp, 'bad.tar.gz');
    fs.writeFileSync(bad, flipped);
    await expect(readTarGz(bad, async () => undefined)).rejects.toBeTruthy();
  });

  it('위험한 항목 이름은 거부', async () => {
    const w = TarGzWriter.open(path.join(tmp, 'c.tar.gz'));
    for (const n of ['../x', '/abs', 'a/../b', 'a\\b', '']) await expect(w.add(n, Buffer.from('x'))).rejects.toBeTruthy();
    await w.abort();
    expect(fs.existsSync(path.join(tmp, 'c.tar.gz'))).toBe(false);
    expect(TarFormatError).toBeTruthy();
  });

  it('파일을 읽지 못하면 서버를 끄지 않고 오류로 알린다', async () => {
    // 폴더는 열 수는 있어도 읽을 수 없다 (권한 없음·NAS 끊김과 같은 길)
    await expect(readTarGz(tmp, async () => undefined)).rejects.toMatchObject({ code: expect.stringMatching(/EISDIR|EACCES|EPERM/) });
    await expect(readTarGz(path.join(tmp, 'none.tar.gz'), async () => undefined)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
