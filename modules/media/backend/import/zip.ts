import { inflateRawSync } from 'node:zlib';

// ── ZIP 읽기 (의존성 없음) ──────────────────────────────────────────
//
// 메모리 안에서만 읽고 디스크에 풀지 않는다 (경로 조작이 있어도 쓸 곳이 없음).
// 목록은 끝의 중앙 디렉터리에서 읽는다. 글 파일(.md·.csv)만 필요할 때 풀고, 푼 크기에 한도를 둔다.
// 지원: 저장(0)·deflate(8). 암호·ZIP64(4GB 넘는 것)는 거절.

export type ZipErrorCode = 'NOT_ZIP' | 'ZIP_UNSUPPORTED' | 'ZIP_TOO_LARGE';

export class ZipError extends Error {
  constructor(
    public readonly code: ZipErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'ZipError';
  }
}

export interface ZipEntry {
  /** '/' 로 나눈 경로 (NFC) */
  path: string;
  size: number;
  /** 풀어서 읽기 — budget 만큼만 (넘으면 ZIP_TOO_LARGE) */
  read(budget: ZipBudget): Buffer;
}

/** 푼 크기 한도 (압축 폭탄 막기) — 읽을 때마다 줄어듦 */
export interface ZipBudget {
  left: number;
}

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;
const MAX_ENTRIES = 50_000;

function decodeName(raw: Buffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(raw).normalize('NFC');
  } catch {
    return new TextDecoder('euc-kr').decode(raw).normalize('NFC');
  }
}

export function readZip(buf: Buffer): ZipEntry[] {
  // 끝 표시(EOCD)는 뒤에서 22바이트 + 주석(최대 65535) 안에 있다
  let end = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--) {
    if (buf.readUInt32LE(i) === EOCD) {
      end = i;
      break;
    }
  }
  if (end < 0) throw new ZipError('NOT_ZIP', 'ZIP 파일이 아닙니다.');
  const count = buf.readUInt16LE(end + 10);
  const dirStart = buf.readUInt32LE(end + 16);
  if (count === 0xffff || dirStart === 0xffffffff) throw new ZipError('ZIP_UNSUPPORTED', 'ZIP64 는 지원하지 않습니다.');
  if (count > MAX_ENTRIES) throw new ZipError('ZIP_TOO_LARGE', 'ZIP 안의 파일이 너무 많습니다.');

  const out: ZipEntry[] = [];
  let p = dirStart;
  for (let n = 0; n < count; n++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== CENTRAL) throw new ZipError('NOT_ZIP', 'ZIP 목록이 깨졌습니다.');
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const packed = buf.readUInt32LE(p + 20);
    const size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const skip = buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
    const offset = buf.readUInt32LE(p + 42);
    const path = decodeName(buf.subarray(p + 46, p + 46 + nameLen)).replace(/\\/g, '/');
    p += 46 + nameLen + skip;
    if (path.endsWith('/')) continue;
    out.push({
      path,
      size,
      read: (budget) => {
        if ((flags & 1) !== 0) throw new ZipError('ZIP_UNSUPPORTED', '암호가 걸린 ZIP 은 읽을 수 없습니다.');
        if (method !== 0 && method !== 8) throw new ZipError('ZIP_UNSUPPORTED', '지원하지 않는 압축 방식입니다.');
        if (size > budget.left) throw new ZipError('ZIP_TOO_LARGE', '푼 크기가 너무 큽니다.');
        if (offset + 30 > buf.length || buf.readUInt32LE(offset) !== LOCAL) throw new ZipError('NOT_ZIP', 'ZIP 이 깨졌습니다.');
        const start = offset + 30 + buf.readUInt16LE(offset + 26) + buf.readUInt16LE(offset + 28);
        if (start + packed > buf.length) throw new ZipError('NOT_ZIP', 'ZIP 이 깨졌습니다.');
        const body = buf.subarray(start, start + packed);
        let data: Buffer;
        if (method === 0) data = body;
        else {
          try {
            // 적힌 크기를 믿지 않고 남은 한도까지만 푼다
            data = inflateRawSync(body, { maxOutputLength: Math.max(1, budget.left) });
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') throw new ZipError('ZIP_TOO_LARGE', '푼 크기가 너무 큽니다.');
            throw new ZipError('NOT_ZIP', 'ZIP 이 깨졌습니다.');
          }
        }
        budget.left -= data.length;
        return data;
      },
    });
  }
  return out;
}
