import { MediaError } from './errors.js';

// ── Core 파일 저장소 중 미디어 기록이 쓰는 부분 ───────────────────
//
// 모듈은 apps/api 코드를 import하지 않으므로(module-registry가 services로 넣어 줌) 필요한 모양만 적는다.
// 실제 구현: apps/api/src/storage/service.ts (StorageService).
// 오류는 이름으로 구분한다: 'StorageUnavailableError'(저장소에 연결 못 함 — 다시 시도), 'StorageNotFoundError'(파일 없음).

export interface FileStore {
  registerKind(def: {
    module: string;
    kind: string;
    label: string;
    folder?: string;
    listRefs?: () => Promise<string[]>;
  }): void;
  put(
    module: string,
    kind: string,
    file: { data: Buffer; originalName: string; contentType?: string },
  ): Promise<{ ref: string; backendId: string; key: string }>;
  read(ref: string): Promise<{ data: Buffer; location: { key: string; backendId: string } }>;
  remove(ref: string): Promise<boolean>;
  isManagedRef(ref: string | null | undefined): boolean;
}

export interface StorageUnavailableLike {
  name: 'StorageUnavailableError';
  code: string;
  backendId: string;
  backendName: string;
  message: string;
}

export function isStorageUnavailable(err: unknown): err is StorageUnavailableLike {
  return err instanceof Error && err.name === 'StorageUnavailableError';
}

/** 올리는 그림(포스터·도서 표지)의 크기 한도 */
export const IMAGE_MAX_BYTES = 5 * 1024 * 1024;

/** 그림으로 받는 형식 — 내용 앞부분으로 판단 (파일 이름·보낸 형식은 믿지 않음, HTML 등은 거절) */
export function detectImageType(buf: Buffer): { mime: string; ext: string } | null {
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return { mime: 'image/png', ext: 'png' };
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { mime: 'image/jpeg', ext: 'jpg' };
  if (buf.length >= 6 && (buf.subarray(0, 6).toString('ascii') === 'GIF87a' || buf.subarray(0, 6).toString('ascii') === 'GIF89a')) {
    return { mime: 'image/gif', ext: 'gif' };
  }
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    return { mime: 'image/webp', ext: 'webp' };
  }
  return null;
}

/** 사용자가 올린 그림을 확인해 저장소(media:poster)에 넣고 ref 를 준다 */
export async function putImage(files: FileStore | null, data: Buffer, originalName: string): Promise<string> {
  if (data.length > IMAGE_MAX_BYTES) throw new MediaError(413, 'POSTER_TOO_LARGE', '그림은 5MB까지 넣을 수 있습니다.');
  const type = detectImageType(data);
  if (!type) throw new MediaError(400, 'NOT_AN_IMAGE', 'PNG·JPEG·GIF·WebP 그림만 넣을 수 있습니다.');
  const safeName = `${originalName.replace(/\.[^.]*$/, '').replace(/[^\p{L}\p{N}_-]+/gu, '_').slice(0, 60) || 'poster'}.${type.ext}`;
  return (await storeOf(files).put('media', 'poster', { data, originalName: safeName, contentType: type.mime })).ref;
}

export async function readImage(files: FileStore | null, ref: string): Promise<{ data: Buffer; mime: string }> {
  const { data } = await storeOf(files).read(ref);
  return { data, mime: detectImageType(data)?.mime ?? 'application/octet-stream' };
}

/** 표에서 뺀 그림의 파일을 지운다 (못 지워도 기록은 그대로) */
export async function removeImage(files: FileStore | null, ref: string | null): Promise<void> {
  if (ref && files?.isManagedRef(ref)) await files.remove(ref).catch(() => undefined);
}

function storeOf(files: FileStore | null): FileStore {
  if (!files) throw new MediaError(503, 'STORAGE_MISSING', '파일 저장소가 없습니다.');
  return files;
}
