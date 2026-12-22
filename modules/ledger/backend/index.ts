import type { Router } from 'express';

import type { DbProvider } from '@fieldstack/core' with { "resolution-mode": "import" };

import type { FileStore } from './file-store.js';
import { LedgerService } from './service.js';
import { createLedgerRouter } from './routes.js';

// ── Module Loader 계약 ────────────────────────────────────────
//
// module-registry.ts가 이 파일을 동적으로 import하고
// `createRouter(services)` 를 호출해 Express Router를 얻는다.
//
// ⚠️ @fieldstack/core에서 값(value)을 import하면 모듈 디렉터리에서
//    경로를 찾지 못해 런타임 오류가 발생한다.
//    마이그레이션 실행은 module-registry.ts에서 처리하고,
//    DB 프로바이더는 services.db를 통해 주입받는다.

interface ModuleServices {
  jwtManager: { verifyAccessToken(token: string): Promise<{ userId: string; email: string }> };
  db: DbProvider;
  // 영구 데이터 위치 (apps/api config/data-paths.ts의 DataPaths)
  dataPaths: { root: string; legacy: { workDir: string } };
  // Core 파일 저장소 (로컬·NAS·S3 — 어느 저장소인지는 관리자 규칙)
  storage: FileStore;
  // Core 알림함 (단계 13 — 없는 예전 Core 에서도 돌게 선택)
  notifications?: {
    notifyUser(
      userId: string,
      input: { event: string; title: string; body?: string; level?: 'info' | 'ok' | 'warn' | 'error'; link?: string | null },
    ): Promise<unknown>;
  };
}

export function createRouter(services: ModuleServices): Router {
  // 새 영수증은 Core 저장소에 쓴다 (기본: 로컬 = <데이터 루트>/uploads/ledger/receipts).
  // 예전 위치(실행 폴더) 영수증은 실행 폴더 기준으로 읽기만 한다.
  const service = new LedgerService(
    services.db,
    { dataRoot: services.dataPaths.root, legacyBaseDir: services.dataPaths.legacy.workDir },
    services.storage,
  );
  services.storage.registerKind({
    module: 'ledger',
    kind: 'receipt',
    label: '가계부 영수증',
    folder: 'receipts',
    listRefs: () => service.listReceiptRefs(),
  });
  return createLedgerRouter(service, services.jwtManager, async (userId, r) => {
    await services.notifications?.notifyUser(userId, {
      event: 'import.result',
      level: r.errors > 0 ? 'warn' : 'ok',
      title: `가계부 CSV 가져오기 완료 — ${r.inserted}건 추가`,
      body: `추가 ${r.inserted}건${r.skippedDuplicates > 0 ? `, 중복이라 건너뜀 ${r.skippedDuplicates}건` : ''}${r.errors > 0 ? `, 읽지 못한 줄 ${r.errors}개` : ''}`,
      link: '#ledger',
    });
  });
}
