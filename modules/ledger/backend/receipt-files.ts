import fs from 'fs';
import path from 'path';

// ── 영수증 파일 위치 ──────────────────────────────────────────
//
// 새 영수증: <데이터 루트>/uploads/ledger/receipts/<항목 id><확장자>
//   DB(receipt_path)에는 데이터 루트 기준 키 'uploads/ledger/receipts/<파일>'을 저장한다.
// 예전 영수증: 예전 버전은 실행 폴더(process.cwd()) 기준 'data/ledger/receipts/<파일>'을 저장했다
//   (Windows에서는 '\' 구분자). 이런 키는 예전 기준 폴더에서 그대로 읽기만 하고,
//   예전 파일은 지우거나 덮어쓰지 않는다. 옮기는 것은 이전 도구(apps/api migrate-data)가 하고,
//   그때 DB 키도 'uploads/ledger/receipts/<파일>'로 바꾼다.

export interface ReceiptStorageOptions {
  /** 데이터 루트 (FIELDSTACK_DATA_DIR) */
  dataRoot: string;
  /** 예전 상대 경로의 기준이던 실행 폴더 */
  legacyBaseDir: string;
}

export const RECEIPT_KEY_PREFIX = 'uploads/ledger/receipts/';

export interface ResolvedReceipt {
  fullPath: string;
  /** 예전 위치 파일이면 true (읽기만 함) */
  legacy: boolean;
}

function isInside(base: string, target: string): boolean {
  const rel = path.relative(base, target);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

export class ReceiptFiles {
  constructor(private readonly opts: ReceiptStorageOptions) {}

  get dir(): string {
    return path.join(this.opts.dataRoot, ...RECEIPT_KEY_PREFIX.split('/').filter(Boolean));
  }

  /** DB에 저장된 키 → 실제 파일 경로. 기준 폴더 밖을 가리키는 키는 null. */
  resolve(key: string): ResolvedReceipt | null {
    const norm = key.replace(/\\/g, '/');
    if (path.isAbsolute(norm) || path.win32.isAbsolute(key)) return null;
    const legacy = !norm.startsWith(RECEIPT_KEY_PREFIX);
    const base = legacy ? this.opts.legacyBaseDir : this.opts.dataRoot;
    const fullPath = path.resolve(base, ...norm.split('/').filter(Boolean));
    // 새 키는 영수증 폴더 안, 예전 키는 예전 기준 폴더 안만 허용
    return isInside(legacy ? base : this.dir, fullPath) ? { fullPath, legacy } : null;
  }

  /** 새 영수증 저장 → DB에 넣을 키 */
  save(entryId: string, originalName: string, data: Buffer): string {
    const rawExt = path.extname(originalName).toLowerCase();
    const ext = /^\.[a-z0-9]{1,10}$/.test(rawExt) ? rawExt : '.bin';
    const safeId = entryId.replace(/[^a-zA-Z0-9-]/g, '');
    if (!safeId) throw new Error('invalid entry id');
    const filename = `${safeId}${ext}`;
    fs.mkdirSync(this.dir, { recursive: true });
    fs.writeFileSync(path.join(this.dir, filename), data);
    return `${RECEIPT_KEY_PREFIX}${filename}`;
  }

  /**
   * 데이터 루트 안의 영수증 파일만 지운다. 예전 위치 파일은 남긴다.
   * 반환: 실제로 지웠으면 true.
   */
  remove(key: string): boolean {
    const resolved = this.resolve(key);
    if (!resolved || resolved.legacy) return false;
    if (!fs.existsSync(resolved.fullPath)) return false;
    fs.unlinkSync(resolved.fullPath);
    return true;
  }

  /** 읽을 수 있는 파일 경로 (없으면 null) */
  existingPath(key: string): string | null {
    const resolved = this.resolve(key);
    return resolved && fs.existsSync(resolved.fullPath) ? resolved.fullPath : null;
  }
}
