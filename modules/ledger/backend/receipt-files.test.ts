import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { RECEIPT_KEY_PREFIX, ReceiptFiles } from './receipt-files.js';

let tmp: string;
let dataRoot: string;
let workDir: string;
let files: ReceiptFiles;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-receipts-'));
  dataRoot = path.join(tmp, 'data');
  workDir = path.join(tmp, 'app', 'apps', 'api');
  fs.mkdirSync(workDir, { recursive: true });
  files = new ReceiptFiles({ dataRoot, legacyBaseDir: workDir });
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('영수증 파일', () => {
  it('새 영수증은 데이터 루트 아래에만 저장하고 키를 돌려준다', () => {
    const key = files.save('0b6f1b9e-1111-4222-8333-444455556666', 'photo.JPG', Buffer.from('img'));
    expect(key).toBe(`${RECEIPT_KEY_PREFIX}0b6f1b9e-1111-4222-8333-444455556666.jpg`);
    const full = files.existingPath(key);
    expect(full).toBe(path.join(dataRoot, 'uploads', 'ledger', 'receipts', '0b6f1b9e-1111-4222-8333-444455556666.jpg'));
    expect(fs.readFileSync(full!, 'utf-8')).toBe('img');
    expect(fs.readdirSync(workDir)).toEqual([]);
  });

  it('이상한 확장자는 .bin으로 저장', () => {
    expect(files.save('abc', 'x.p/../hp', Buffer.from('a'))).toBe(`${RECEIPT_KEY_PREFIX}abc.bin`);
    expect(files.save('abc', 'noext', Buffer.from('a'))).toBe(`${RECEIPT_KEY_PREFIX}abc.bin`);
  });

  it('예전 키(실행 폴더 기준, / 또는 \\ 구분자)를 읽을 수 있다', () => {
    const legacyDir = path.join(workDir, 'data', 'ledger', 'receipts');
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(path.join(legacyDir, 'old.png'), 'old');
    expect(files.existingPath('data/ledger/receipts/old.png')).toBe(path.join(legacyDir, 'old.png'));
    expect(files.existingPath('data\\ledger\\receipts\\old.png')).toBe(path.join(legacyDir, 'old.png'));
  });

  it('예전 위치 파일은 지우지 않는다', () => {
    const legacyFile = path.join(workDir, 'data', 'ledger', 'receipts', 'old.png');
    fs.mkdirSync(path.dirname(legacyFile), { recursive: true });
    fs.writeFileSync(legacyFile, 'old');
    expect(files.remove('data/ledger/receipts/old.png')).toBe(false);
    expect(fs.readFileSync(legacyFile, 'utf-8')).toBe('old');
  });

  it('데이터 루트의 영수증은 지울 수 있다', () => {
    const key = files.save('abc', 'a.png', Buffer.from('a'));
    expect(files.remove(key)).toBe(true);
    expect(files.existingPath(key)).toBeNull();
  });

  it('기준 폴더 밖을 가리키는 키는 거부', () => {
    expect(files.resolve('uploads/ledger/receipts/../../../../etc/passwd')).toBeNull();
    expect(files.resolve('../outside.png')).toBeNull();
    expect(files.resolve('/etc/passwd')).toBeNull();
    expect(files.resolve('C:\\Windows\\win.ini')).toBeNull();
  });
});
