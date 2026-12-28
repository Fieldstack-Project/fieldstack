import type { Router } from 'express';

import type { DbProvider } from '@fieldstack/core' with { 'resolution-mode': 'import' };

import { BookService } from './books.js';
import type { FileStore } from './file-store.js';
import { ImportService } from './import/service.js';
import { InfoService, registerIntegrations, unregisterIntegrations, type Integrations } from './info/service.js';
import { createMediaRouter } from './routes.js';
import { MediaService } from './service.js';

// ── 미디어 기록 모듈 (단계 15) ─────────────────────────────────────
//
// module-registry.ts 가 이 파일을 불러 createRouter(services) 로 Express Router 를 얻는다.
// apps/api 코드는 import 하지 않는다 — 필요한 Core 기능은 services 로 받는다 (DB·인증·파일 저장소·개인 설정·ServiceRegistry).
// 마이그레이션은 module-registry 가 backend/migrations 를 돌린다.

interface ModuleServices {
  db: DbProvider;
  jwtManager: { verifyAccessToken(token: string): Promise<{ userId: string; email: string }> };
  /** Core 파일 저장소 (포스터) — 없는 예전 Core 에서는 포스터만 안 됨 */
  storage?: FileStore;
  /** 외부 API 연동 관리 — 없는 예전 Core 에서는 정보 찾기만 안 됨 */
  integrations?: Integrations;
  scheduler?: {
    register(def: { name: string; cronExpr: string; handler: () => Promise<void> }): void;
    unregister(name: string): boolean;
  };
  prefs?: { get(userId: string): Promise<{ timezone: string | null }> };
  serviceRegistry?: {
    register(name: string, service: unknown): void;
    unregister(name: string): boolean;
  };
}

/** 다른 모듈·가져오기 도구가 쓰는 가벼운 조회 (ServiceRegistry 'media.library') */
export interface MediaLibraryApi {
  findWorks: MediaService['findWorks'];
}

function todayIn(timezone: string | null): string {
  const opts: Intl.DateTimeFormatOptions = { year: 'numeric', month: '2-digit', day: '2-digit' };
  try {
    return new Intl.DateTimeFormat('en-CA', timezone ? { ...opts, timeZone: timezone } : opts).format(new Date());
  } catch {
    return new Intl.DateTimeFormat('en-CA', opts).format(new Date());
  }
}

const INFO_TASK = 'media-info-refresh';
let startupTimer: NodeJS.Timeout | null = null;

export function createRouter(services: ModuleServices): Router {
  const service = new MediaService(services.db, services.storage ?? null, {
    // "오늘"(시작·완료 날짜 기본값)은 사용자 시간대
    todayOf: services.prefs ? async (userId) => todayIn((await services.prefs!.get(userId)).timezone) : undefined,
  });

  const books = new BookService(services.db, services.storage ?? null);

  if (services.integrations) registerIntegrations(services.integrations);
  const info = new InfoService(services.db, services.storage ?? null, services.integrations ?? null);

  services.storage?.registerKind({
    module: 'media',
    kind: 'poster',
    label: '미디어 포스터·도서 표지',
    folder: 'posters',
    listRefs: async () => [...(await service.listPosterRefs()), ...(await info.listPosterRefs()), ...(await books.listCoverRefs())],
  });

  services.storage?.registerKind({
    module: 'media',
    kind: 'service-logo',
    label: '볼 수 있는 곳 로고',
    folder: 'service-logos',
    listRefs: () => info.logos.listRefs(),
  });

  const library: MediaLibraryApi = { findWorks: (userId, q) => service.findWorks(userId, q) };
  services.serviceRegistry?.register('media.library', library);

  // 받은 정보의 보관 기간 — 하루 한 번 + 켜진 뒤 한 번 (오래 꺼져 있었거나 옛 백업을 복원했을 때)
  if (services.scheduler) {
    const maintain = async (): Promise<void> => {
      await info.maintain();
    };
    services.scheduler.register({ name: INFO_TASK, cronExpr: '20 4 * * *', handler: maintain });
    startupTimer = setTimeout(() => void maintain().catch(() => undefined), 60_000);
    startupTimer.unref();
  }

  return createMediaRouter(service, books, new ImportService(services.db), info, services.jwtManager);
}

export function shutdown(services: Pick<ModuleServices, 'serviceRegistry' | 'scheduler' | 'integrations'>): void {
  if (startupTimer) clearTimeout(startupTimer);
  startupTimer = null;
  services.scheduler?.unregister(INFO_TASK);
  if (services.integrations) unregisterIntegrations(services.integrations);
  services.serviceRegistry?.unregister('media.library');
}
