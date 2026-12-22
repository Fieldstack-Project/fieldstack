// ── Core 파일 저장소 중 가계부가 쓰는 부분 ───────────────────────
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
  /** 저장소가 맡는 ref인지 ('file:…' 또는 6단계 키 'uploads/…') */
  isManagedRef(ref: string | null | undefined): boolean;
}

/** 저장소 연결 실패 오류의 모양 */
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
