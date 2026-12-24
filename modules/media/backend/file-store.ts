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

/** 포스터로 받는 그림 형식 — 내용 앞부분으로 판단 (파일 이름·보낸 형식은 믿지 않음, HTML 등은 거절) */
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
