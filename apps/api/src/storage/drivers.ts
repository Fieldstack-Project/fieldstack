import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { EMPTY_SHA256, sha256Hex, signRequest, uriEncode, type SigV4Credentials } from './sigv4';

// ── 저장소 드라이버 ────────────────────────────────────────────
//
// 저장소 하나에 파일을 쓰고 읽는 방법. 키(object key)는 저장소 안의 상대 위치 (예: ledger/receipts/<uuid>.jpg).
//   - 폴더 드라이버: 로컬(<데이터 루트>/uploads)과 NAS(OS가 마운트한 경로). NAS는 폴더를 만들지 않고,
//     연결할 때 남긴 표시 파일(.fieldstack-storage.json)이 있어야 쓴다 — 마운트가 풀려 빈 마운트 지점만 남았을 때
//     로컬 디스크에 몰래 쓰지 않게.
//   - S3 호환 드라이버: 엔드포인트·버킷·지역·경로 스타일. 서명은 sigv4.ts.
// 연결 문제(폴더 없음·표시 파일 없음·네트워크·인증)는 StorageUnavailableError, 파일이 없으면 StorageNotFoundError.

export type UnavailableCode =
  | 'STORAGE_PATH_MISSING'
  | 'STORAGE_MARKER_MISSING'
  | 'STORAGE_MARKER_MISMATCH'
  | 'STORAGE_NOT_WRITABLE'
  | 'STORAGE_NETWORK'
  | 'STORAGE_TIMEOUT'
  | 'STORAGE_AUTH'
  | 'STORAGE_BUCKET_MISSING'
  | 'STORAGE_KEY_MISSING'
  | 'STORAGE_KEY_UNREADABLE'
  | 'STORAGE_REMOTE_ERROR'
  | 'STORAGE_IO';

export class StorageUnavailableError extends Error {
  public backendId = '';
  public backendName = '';
  public constructor(
    public readonly code: UnavailableCode,
    message: string,
  ) {
    super(message);
    this.name = 'StorageUnavailableError';
  }
}

export class StorageNotFoundError extends Error {
  public constructor(public readonly key: string) {
    super(`파일이 저장소에 없습니다 (${key})`);
    this.name = 'StorageNotFoundError';
  }
}

export interface CheckStep {
  step: string;
  ok: boolean;
  detail?: string;
}

export interface StorageDriver {
  put(key: string, data: Buffer, contentType?: string): Promise<void>;
  get(key: string): Promise<Buffer>;
  /** 없으면 null */
  stat(key: string): Promise<{ size: number } | null>;
  /** 없어도 오류 아님 */
  remove(key: string): Promise<void>;
  /** 연결·쓰기·읽기·지우기 시험 (작은 시험 파일) */
  check(opts?: { initialize?: boolean }): Promise<CheckStep[]>;
}

const KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/;

/** 저장소 시험(check)이 잠깐 쓰고 지우는 파일 */
const CHECK_KEY_RE = /^\.fieldstack-check\/[0-9a-f-]{36}\.txt$/;

export function assertValidKey(key: string): void {
  if (CHECK_KEY_RE.test(key)) return;
  if (!KEY_RE.test(key) || key.split('/').some((s) => s === '.' || s === '..') || key.length > 512) {
    throw new Error(`잘못된 파일 키입니다: ${JSON.stringify(key.slice(0, 80))}`);
  }
}

const OPERATION_TIMEOUT_MS = 15_000;

/** 끊긴 네트워크 공유에서 파일 작업이 오래 멈춰도 요청이 끝나게 */
async function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new StorageUnavailableError('STORAGE_TIMEOUT', `${what}: ${Math.round(ms / 1000)}초 안에 응답이 없습니다`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// ── 폴더 (로컬 · NAS) ──────────────────────────────────────────

export const MARKER_FILE = '.fieldstack-storage.json';

const FS_CODE_TEXT: Record<string, string> = {
  ENOENT: '폴더가 없습니다',
  EACCES: '권한이 없습니다',
  EPERM: '권한이 없습니다',
  EROFS: '읽기 전용입니다',
  ENOSPC: '공간이 없습니다',
  ENOTDIR: '폴더가 아닙니다',
  EIO: '입출력 오류',
  EHOSTDOWN: '서버가 꺼져 있습니다',
  ENOTCONN: '연결이 끊겼습니다',
  ESTALE: '연결이 끊겼습니다 (stale)',
  EBUSY: '사용 중입니다',
};

function fsError(err: unknown, where: string): StorageUnavailableError {
  const code = (err as NodeJS.ErrnoException)?.code ?? 'EIO';
  const text = FS_CODE_TEXT[code] ?? '파일 작업 실패';
  const kind: UnavailableCode = code === 'ENOENT' ? 'STORAGE_PATH_MISSING' : code === 'EACCES' || code === 'EPERM' || code === 'EROFS' || code === 'ENOSPC' ? 'STORAGE_NOT_WRITABLE' : 'STORAGE_IO';
  return new StorageUnavailableError(kind, `${where}: ${text} (${code})`);
}

export interface FolderDriverOptions {
  root: string;
  /** NAS: 표시 파일을 확인하고 기준 폴더를 만들지 않음 */
  mounted: boolean;
  backendId: string;
  timeoutMs?: number;
}

export class FolderDriver implements StorageDriver {
  public constructor(private readonly opts: FolderDriverOptions) {}

  private get timeout(): number {
    return this.opts.timeoutMs ?? OPERATION_TIMEOUT_MS;
  }

  private file(key: string): string {
    assertValidKey(key);
    const full = path.resolve(this.opts.root, ...key.split('/'));
    const rel = path.relative(path.resolve(this.opts.root), full);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('잘못된 파일 키입니다');
    return full;
  }

  /** 기준 폴더가 살아 있는지: 폴더 있음 + (NAS면) 이 저장소의 표시 파일 */
  private async ready(): Promise<void> {
    const root = this.opts.root;
    let st: fs.Stats;
    try {
      st = await fs.promises.stat(root);
    } catch (err) {
      if (!this.opts.mounted && (err as NodeJS.ErrnoException).code === 'ENOENT') return; // 로컬은 쓸 때 만든다
      throw (err as NodeJS.ErrnoException).code === 'ENOENT'
        ? new StorageUnavailableError('STORAGE_PATH_MISSING', `폴더를 찾을 수 없습니다 (${root}) — 마운트가 풀렸거나 이름이 바뀌었을 수 있습니다`)
        : fsError(err, root);
    }
    if (!st.isDirectory()) throw new StorageUnavailableError('STORAGE_PATH_MISSING', `폴더가 아닙니다 (${root})`);
    if (!this.opts.mounted) return;
    let marker: { backendId?: string };
    try {
      marker = JSON.parse(await fs.promises.readFile(path.join(root, MARKER_FILE), 'utf-8')) as { backendId?: string };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new StorageUnavailableError(
          'STORAGE_MARKER_MISSING',
          `저장소 표시 파일(${MARKER_FILE})이 없습니다 (${root}) — NAS가 마운트되지 않아 빈 마운트 지점만 보이는 것일 수 있습니다`,
        );
      }
      throw fsError(err, path.join(root, MARKER_FILE));
    }
    if (marker.backendId !== this.opts.backendId) {
      throw new StorageUnavailableError('STORAGE_MARKER_MISMATCH', `이 폴더는 다른 저장소(${String(marker.backendId)})의 폴더입니다 (${root})`);
    }
  }

  public async put(key: string, data: Buffer): Promise<void> {
    const target = this.file(key);
    await withTimeout(
      (async () => {
        await this.ready();
        try {
          await fs.promises.mkdir(path.dirname(target), { recursive: true });
          const tmp = `${target}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
          await fs.promises.writeFile(tmp, data);
          await fs.promises.rename(tmp, target);
        } catch (err) {
          throw fsError(err, target);
        }
      })(),
      this.timeout,
      '파일 쓰기',
    );
  }

  public async get(key: string): Promise<Buffer> {
    const target = this.file(key);
    return withTimeout(
      (async () => {
        await this.ready();
        try {
          return await fs.promises.readFile(target);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw new StorageNotFoundError(key);
          throw fsError(err, target);
        }
      })(),
      this.timeout,
      '파일 읽기',
    );
  }

  public async stat(key: string): Promise<{ size: number } | null> {
    const target = this.file(key);
    return withTimeout(
      (async () => {
        await this.ready();
        try {
          const st = await fs.promises.stat(target);
          return st.isFile() ? { size: st.size } : null;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
          throw fsError(err, target);
        }
      })(),
      this.timeout,
      '파일 확인',
    );
  }

  public async remove(key: string): Promise<void> {
    const target = this.file(key);
    await withTimeout(
      (async () => {
        await this.ready();
        try {
          await fs.promises.unlink(target);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
          throw fsError(err, target);
        }
      })(),
      this.timeout,
      '파일 지우기',
    );
  }

  public async check(opts: { initialize?: boolean } = {}): Promise<CheckStep[]> {
    const steps: CheckStep[] = [];
    const root = this.opts.root;
    const run = async (): Promise<void> => {
      if (this.opts.mounted && opts.initialize) {
        // 처음 연결: 폴더는 있어야 하고(만들지 않음), 표시 파일이 없으면 남긴다
        try {
          const st = await fs.promises.stat(root);
          if (!st.isDirectory()) throw new StorageUnavailableError('STORAGE_PATH_MISSING', `폴더가 아닙니다 (${root})`);
        } catch (err) {
          if (err instanceof StorageUnavailableError) throw err;
          throw (err as NodeJS.ErrnoException).code === 'ENOENT'
            ? new StorageUnavailableError('STORAGE_PATH_MISSING', `폴더를 찾을 수 없습니다 (${root}) — 먼저 OS에서 NAS를 마운트하세요 (Fieldstack은 폴더를 만들지 않음)`)
            : fsError(err, root);
        }
        const markerPath = path.join(root, MARKER_FILE);
        if (!fs.existsSync(markerPath)) {
          try {
            await fs.promises.writeFile(markerPath, `${JSON.stringify({ backendId: this.opts.backendId, createdAt: new Date().toISOString(), note: 'Fieldstack 저장소 표시 파일 — 지우지 마세요' }, null, 2)}\n`, { flag: 'wx' });
            steps.push({ step: '표시 파일 만들기', ok: true });
          } catch (err) {
            throw fsError(err, markerPath);
          }
        }
      }
      await this.ready();
      steps.push({ step: this.opts.mounted ? '폴더·표시 파일 확인' : '폴더 확인', ok: true });
      const key = `.fieldstack-check/${crypto.randomUUID()}.txt`;
      const body = Buffer.from(`fieldstack check ${new Date().toISOString()}`);
      await this.put(key, body);
      steps.push({ step: '쓰기', ok: true });
      const back = await this.get(key);
      if (!back.equals(body)) throw new StorageUnavailableError('STORAGE_IO', '쓴 내용과 읽은 내용이 다릅니다');
      steps.push({ step: '읽기', ok: true });
      await this.remove(key);
      steps.push({ step: '지우기', ok: true });
    };
    try {
      await withTimeout(run(), this.timeout, '저장소 시험');
    } catch (err) {
      steps.push({ step: '실패', ok: false, detail: (err as Error).message });
      throw Object.assign(err as Error, { steps });
    }
    return steps;
  }
}

// ── S3 호환 ────────────────────────────────────────────────────

export interface S3Config {
  endpoint: string;
  region: string;
  bucket: string;
  /** true: <엔드포인트>/<버킷>/<키> (MinIO 등), false: <버킷>.<엔드포인트 호스트>/<키> */
  pathStyle: boolean;
  /** 버킷 안 앞부분 (예: fieldstack/) */
  prefix: string;
}

function xmlValue(xml: string, tag: string): string | null {
  const m = new RegExp(`<${tag}>([^<]{0,300})</${tag}>`).exec(xml);
  return m ? m[1]! : null;
}

export class S3Driver implements StorageDriver {
  public constructor(
    private readonly cfg: S3Config,
    private readonly creds: SigV4Credentials,
    private readonly opts: { timeoutMs?: number; fetchImpl?: typeof fetch } = {},
  ) {}

  private url(key: string): URL {
    assertValidKey(key);
    const full = `${this.cfg.prefix}${key}`;
    const base = new URL(this.cfg.endpoint);
    const basePath = base.pathname.replace(/\/+$/, '');
    if (this.cfg.pathStyle) {
      return new URL(`${base.protocol}//${base.host}${basePath}/${uriEncode(this.cfg.bucket, false)}/${uriEncode(full, true)}`);
    }
    return new URL(`${base.protocol}//${this.cfg.bucket}.${base.host}${basePath}/${uriEncode(full, true)}`);
  }

  private async send(method: string, key: string, body?: Buffer, contentType?: string): Promise<Response> {
    const url = this.url(key);
    const headers: Record<string, string> = {};
    if (contentType) headers['content-type'] = contentType;
    const signed = signRequest(this.creds, {
      method,
      url,
      region: this.cfg.region,
      headers,
      payloadHash: body ? sha256Hex(body) : EMPTY_SHA256,
    });
    const timeout = this.opts.timeoutMs ?? OPERATION_TIMEOUT_MS;
    const doFetch = this.opts.fetchImpl ?? fetch;
    try {
      return await doFetch(url, {
        method,
        headers: signed,
        ...(body ? { body: new Uint8Array(body) } : {}),
        signal: AbortSignal.timeout(timeout),
        redirect: 'manual',
      });
    } catch (err) {
      const e = err as Error & { cause?: { code?: string } };
      if (e.name === 'TimeoutError' || e.name === 'AbortError') {
        throw new StorageUnavailableError('STORAGE_TIMEOUT', `S3 엔드포인트(${url.host})가 ${Math.round(timeout / 1000)}초 안에 응답하지 않습니다`);
      }
      const code = e.cause?.code ?? '';
      throw new StorageUnavailableError('STORAGE_NETWORK', `S3 엔드포인트(${url.host})에 연결할 수 없습니다${code ? ` (${code})` : ''}`);
    }
  }

  private async fail(res: Response, what: string): Promise<never> {
    let text = '';
    try {
      text = await res.text();
    } catch {
      // 본문 없음
    }
    // 오류 본문에서 Code·Message만 쓴다 (서명 계산 값·키 ID가 든 다른 칸은 버림)
    const code = xmlValue(text, 'Code') ?? `HTTP ${res.status}`;
    const message = xmlValue(text, 'Message');
    const detail = `${code}${message ? ` — ${message}` : ''}`;
    if (res.status === 403 || res.status === 401 || /SignatureDoesNotMatch|InvalidAccessKeyId|AccessDenied/.test(code)) {
      throw new StorageUnavailableError('STORAGE_AUTH', `S3 ${what}: 인증·권한 오류 (${detail}) — 접근 키와 버킷 권한을 확인하세요`);
    }
    if (code === 'NoSuchBucket') {
      throw new StorageUnavailableError('STORAGE_BUCKET_MISSING', `S3 ${what}: 버킷 "${this.cfg.bucket}"이(가) 없습니다`);
    }
    if (res.status >= 300 && res.status < 400) {
      throw new StorageUnavailableError('STORAGE_REMOTE_ERROR', `S3 ${what}: 다른 주소로 보냄(HTTP ${res.status}) — 지역(region)이나 경로 스타일 설정을 확인하세요`);
    }
    throw new StorageUnavailableError('STORAGE_REMOTE_ERROR', `S3 ${what}: ${detail}`);
  }

  public async put(key: string, data: Buffer, contentType?: string): Promise<void> {
    const res = await this.send('PUT', key, data, contentType ?? 'application/octet-stream');
    if (!res.ok) await this.fail(res, '쓰기');
    await res.arrayBuffer().catch(() => undefined);
  }

  public async get(key: string): Promise<Buffer> {
    const res = await this.send('GET', key);
    if (res.status === 404) {
      const text = await res.text().catch(() => '');
      if (xmlValue(text, 'Code') === 'NoSuchBucket') {
        throw new StorageUnavailableError('STORAGE_BUCKET_MISSING', `S3 읽기: 버킷 "${this.cfg.bucket}"이(가) 없습니다`);
      }
      throw new StorageNotFoundError(key);
    }
    if (!res.ok) await this.fail(res, '읽기');
    return Buffer.from(await res.arrayBuffer());
  }

  public async stat(key: string): Promise<{ size: number } | null> {
    const res = await this.send('HEAD', key);
    if (res.status === 404) return null;
    if (!res.ok) await this.fail(res, '확인');
    const size = Number(res.headers.get('content-length') ?? '0');
    return { size: Number.isFinite(size) ? size : 0 };
  }

  public async remove(key: string): Promise<void> {
    const res = await this.send('DELETE', key);
    if (res.status === 404) return;
    if (!res.ok) await this.fail(res, '지우기');
    await res.arrayBuffer().catch(() => undefined);
  }

  public async check(): Promise<CheckStep[]> {
    const steps: CheckStep[] = [];
    try {
      const key = `.fieldstack-check/${crypto.randomUUID()}.txt`;
      const body = Buffer.from(`fieldstack check ${new Date().toISOString()}`);
      await this.put(key, body, 'text/plain');
      steps.push({ step: '연결·쓰기', ok: true });
      const back = await this.get(key);
      if (!back.equals(body)) throw new StorageUnavailableError('STORAGE_IO', '쓴 내용과 읽은 내용이 다릅니다');
      steps.push({ step: '읽기', ok: true });
      await this.remove(key);
      steps.push({ step: '지우기', ok: true });
    } catch (err) {
      steps.push({ step: '실패', ok: false, detail: (err as Error).message });
      throw Object.assign(err as Error, { steps });
    }
    return steps;
  }
}
