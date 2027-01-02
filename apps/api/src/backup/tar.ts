import crypto from 'node:crypto';
import fs from 'node:fs';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';

// ── 백업 묶음 (tar.gz) ─────────────────────────────────────────
//
// 백업 하나 = 파일 하나(.tar.gz). 표준 tar(ustar + 긴 이름은 PAX)라서 `tar -tzf`로도 열어 볼 수 있다.
// 새 의존성 없이 node:zlib로만 쓴다. 항목마다 SHA-256을 세어 두었다가 manifest.json에 적는다.
//   - 쓰기: <이름>.partial에 쓰고, 끝까지 성공했을 때만 이름을 바꾼다 (공간 없음·쓰기 오류면 partial을 지움).
//   - 읽기: 처음부터 끝까지 차례로 읽으며 항목마다 내용을 넘긴다 (항목 하나는 메모리에 올림 — 영수증 크기 기준).

const BLOCK = 512;

export interface TarEntryInfo {
  path: string;
  size: number;
  sha256: string;
}

function octal(value: number, length: number): string {
  return value.toString(8).padStart(length - 1, '0') + '\0';
}

function header(name: string, size: number, type: '0' | 'x', mtime: number): Buffer {
  const h = Buffer.alloc(BLOCK, 0);
  h.write(name.slice(0, 100), 0, 100, 'utf8');
  h.write(octal(0o600, 8), 100, 8, 'ascii');
  h.write(octal(0, 8), 108, 8, 'ascii');
  h.write(octal(0, 8), 116, 8, 'ascii');
  h.write(octal(size, 12), 124, 12, 'ascii');
  h.write(octal(Math.floor(mtime / 1000), 12), 136, 12, 'ascii');
  h.write('        ', 148, 8, 'ascii');
  h.write(type, 156, 1, 'ascii');
  h.write('ustar\0', 257, 6, 'ascii');
  h.write('00', 263, 2, 'ascii');
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return h;
}

function paxRecord(key: string, value: string): Buffer {
  const body = ` ${key}=${value}\n`;
  let len = Buffer.byteLength(body) + 1;
  while (String(len).length + Buffer.byteLength(body) !== len) len = String(len).length + Buffer.byteLength(body);
  return Buffer.from(`${len}${body}`, 'utf8');
}

/** 이름이 tar 안에서 안전한지: 상대 경로, '..' 없음, 너무 길지 않음 */
export function assertEntryName(name: string): void {
  if (!name || name.startsWith('/') || name.includes('\\') || name.split('/').some((p) => p === '' || p === '.' || p === '..') || Buffer.byteLength(name) > 1000) {
    throw new Error(`잘못된 백업 항목 이름: ${JSON.stringify(name.slice(0, 80))}`);
  }
}

export class TarGzWriter {
  private readonly gzip = zlib.createGzip({ level: 6 });
  private readonly done: Promise<void>;
  private failed: Error | null = null;
  private readonly entries: TarEntryInfo[] = [];
  private bytes = 0;
  private closed = false;

  private constructor(private readonly target: string, fd: number) {
    const out = fs.createWriteStream(target, { fd, mode: 0o600 });
    this.done = pipeline(this.gzip, out);
    this.done.catch((err: unknown) => {
      this.failed = err instanceof Error ? err : new Error(String(err));
    });
  }

  /** 새 묶음 파일을 연다 (이미 있으면 오류 — 덮어쓰지 않음) */
  public static open(target: string): TarGzWriter {
    // 여기서 바로 만들어 둔다: 이미 있으면 즉시 EEXIST (abort가 남의 파일을 지우지 않게)
    const fd = fs.openSync(target, 'wx', 0o600);
    return new TarGzWriter(target, fd);
  }

  public get writtenEntries(): readonly TarEntryInfo[] {
    return this.entries;
  }

  /** 압축 전 바이트 수 */
  public get rawBytes(): number {
    return this.bytes;
  }

  private async write(chunk: Buffer): Promise<void> {
    if (this.failed) throw this.failed;
    this.bytes += chunk.length;
    if (!this.gzip.write(chunk)) {
      await new Promise<void>((resolve, reject) => {
        const onDrain = () => {
          cleanup();
          resolve();
        };
        const onError = (err: Error) => {
          cleanup();
          reject(err);
        };
        const cleanup = () => {
          this.gzip.off('drain', onDrain);
          this.gzip.off('error', onError);
        };
        this.gzip.once('drain', onDrain);
        this.gzip.once('error', onError);
        // 파일 쪽 오류(공간 없음 등)는 pipeline이 알려 준다
        this.done.catch((err: unknown) => {
          cleanup();
          reject(err instanceof Error ? err : new Error(String(err)));
        });
      });
    }
    if (this.failed) throw this.failed;
  }

  /** 항목 하나를 쓴다. 돌려주는 값은 manifest에 적을 크기·SHA-256. */
  public async add(name: string, data: Buffer, mtime = Date.now()): Promise<TarEntryInfo> {
    if (this.closed) throw new Error('백업 묶음이 이미 닫혔습니다');
    assertEntryName(name);
    if (Buffer.byteLength(name) > 100) {
      const pax = paxRecord('path', name);
      await this.write(header(`PaxHeaders/${crypto.createHash('sha1').update(name).digest('hex').slice(0, 40)}`, pax.length, 'x', mtime));
      await this.write(pax);
      await this.write(Buffer.alloc((BLOCK - (pax.length % BLOCK)) % BLOCK));
    }
    await this.write(header(name, data.length, '0', mtime));
    await this.write(data);
    await this.write(Buffer.alloc((BLOCK - (data.length % BLOCK)) % BLOCK));
    const info = { path: name, size: data.length, sha256: crypto.createHash('sha256').update(data).digest('hex') };
    this.entries.push(info);
    return info;
  }

  /** 끝 표시를 쓰고 파일을 닫는다 (디스크에 다 써질 때까지 기다림) */
  public async finish(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.write(Buffer.alloc(BLOCK * 2));
    this.gzip.end();
    await this.done;
    if (this.failed) throw this.failed;
  }

  /** 실패했을 때: 스트림을 닫고 쓰던 파일을 지운다 */
  public async abort(): Promise<void> {
    this.closed = true;
    this.gzip.destroy();
    await this.done.catch(() => undefined);
    await fs.promises.rm(this.target, { force: true }).catch(() => undefined);
  }
}

export interface TarReadEntry {
  path: string;
  data: Buffer;
}

function parseOctal(buf: Buffer): number {
  const text = buf.toString('ascii').replace(/\0.*$/s, '').trim();
  return text ? parseInt(text, 8) : 0;
}

function parsePax(data: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let i = 0;
  while (i < data.length) {
    const space = data.indexOf(0x20, i);
    if (space < 0) break;
    const len = Number(data.subarray(i, space).toString('ascii'));
    if (!Number.isFinite(len) || len <= 0) break;
    const record = data.subarray(space + 1, i + len - 1).toString('utf8');
    const eq = record.indexOf('=');
    if (eq > 0) out[record.slice(0, eq)] = record.slice(eq + 1);
    i += len;
  }
  return out;
}

export class TarFormatError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'TarFormatError';
  }
}

/**
 * tar.gz를 처음부터 읽으며 항목마다 onEntry를 부른다 (일반 파일만). 깨진 파일이면 TarFormatError.
 * onEntry가 false를 돌려주면 그 자리에서 멈춘다.
 */
export async function readTarGz(file: string, onEntry: (entry: TarReadEntry) => Promise<boolean | void> | boolean | void): Promise<void> {
  const source = fs.createReadStream(file);
  const input = source.pipe(zlib.createGunzip());
  // pipe 는 파일 읽기 오류를 넘겨 주지 않는다 — 넘기지 않으면 아무도 받지 않은 오류라 서버가 꺼진다
  source.on('error', (err) => input.destroy(err));
  let buf: Buffer = Buffer.alloc(0);
  let pending: { path: string; size: number; type: string } | null = null;
  let paxPath: string | null = null;
  let stop = false;
  let ended = false;

  const take = (n: number): Buffer | null => {
    if (buf.length < n) return null;
    const out = buf.subarray(0, n);
    buf = buf.subarray(n);
    return out;
  };

  try {
    for await (const chunk of input as AsyncIterable<Buffer>) {
      buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
      while (!stop && !ended) {
        if (!pending) {
          const h = take(BLOCK);
          if (!h) break;
          if (h.every((b) => b === 0)) {
            ended = true;
            break;
          }
          let sum = 0;
          for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : h[i]!;
          if (sum !== parseOctal(h.subarray(148, 156))) throw new TarFormatError('백업 묶음의 머리 정보가 깨졌습니다 (checksum)');
          const name = h.subarray(0, 100).toString('utf8').replace(/\0.*$/s, '');
          const prefix = h.subarray(345, 500).toString('utf8').replace(/\0.*$/s, '');
          pending = { path: prefix ? `${prefix}/${name}` : name, size: parseOctal(h.subarray(124, 136)), type: String.fromCharCode(h[156] ?? 48) };
        }
        const padded = pending.size + ((BLOCK - (pending.size % BLOCK)) % BLOCK);
        const body = take(padded);
        if (!body) break;
        const data = Buffer.from(body.subarray(0, pending.size));
        const entry = pending;
        pending = null;
        if (entry.type === 'x') {
          paxPath = parsePax(data)['path'] ?? null;
          continue;
        }
        if (entry.type !== '0' && entry.type !== '\0') {
          paxPath = null;
          continue;
        }
        const entryPath = paxPath ?? entry.path;
        paxPath = null;
        if ((await onEntry({ path: entryPath, data })) === false) stop = true;
      }
      if (stop || ended) break;
    }
  } catch (err) {
    if (err instanceof TarFormatError) throw err;
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'Z_DATA_ERROR' || code === 'Z_BUF_ERROR' || code === 'ERR_INVALID_ARG_TYPE') {
      throw new TarFormatError(`백업 묶음을 풀지 못했습니다 (${code}) — 파일이 깨졌거나 tar.gz가 아닙니다`);
    }
    throw err;
  } finally {
    input.destroy();
    source.destroy();
  }
  if (!stop && !ended) {
    if (pending) throw new TarFormatError('백업 묶음이 중간에 끊겼습니다 (파일이 덜 복사됐을 수 있음)');
    throw new TarFormatError('백업 묶음의 끝 표시가 없습니다 (파일이 덜 복사됐을 수 있음)');
  }
}

export function sha256(data: Buffer): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}
