import type { NextFunction, Request, Response } from 'express';
import express, { Router } from 'express';

import { isStorageUnavailable } from './file-store.js';
import { EntryInputError, ImportDecisionError, LedgerService } from './service.js';
import {
  CURRENCIES,
  CreateCategorySchema,
  CreateEntrySchema,
  CandidatesQuerySchema,
  CreatePaymentMethodSchema,
  EntryListQuerySchema,
  ExportQuerySchema,
  ImportCommitSchema,
  ImportMappingSchema,
  SummaryQuerySchema,
  UpdateCategorySchema,
  UpdateEntrySchema,
  UpdatePaymentMethodSchema,
  validateBody,
  validateQuery,
} from './validation.js';

// ── 인증 미들웨어 ─────────────────────────────────────────────
//
// @fieldstack/core 직접 import 시 모듈 디렉터리에서 경로 해석 실패.
// verifyAccessToken 덕 타입으로 대체한다.

type JwtManager = { verifyAccessToken(token: string): Promise<{ userId: string; email: string }> };

type AuthedRequest = Request & { ledgerUser?: { userId: string } };

/** 로그인한 사용자 id (auth 미들웨어를 지난 요청에서만 부른다) */
function uid(req: Request): string {
  return (req as AuthedRequest).ledgerUser?.userId ?? '';
}

/** express 5 형식에서 경로 값은 string | string[] — 하나로 */
function param(req: Request, name: string): string {
  const v = (req.params as Record<string, string | string[] | undefined>)[name];
  return Array.isArray(v) ? v[0] ?? '' : v ?? '';
}

/**
 * 헤더의 JSON 읽기. 브라우저는 헤더에 한글(ISO-8859-1 밖 글자)을 넣지 못하므로 화면은 encodeURIComponent 로 보낸다
 * (단계 14 전에는 한글 열 이름이 든 매핑을 그대로 넣어서 브라우저에서 가져오기가 실패했음). 그대로 된 JSON 도 받는다.
 */
function parseHeaderJson(v: string | string[] | undefined): unknown {
  const raw = Array.isArray(v) ? v[0] : v;
  if (!raw) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return JSON.parse(decodeURIComponent(raw));
  }
}

function createAuth(jwtManager: JwtManager) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const header = req.headers.authorization;
    if (!header?.startsWith('Bearer ')) {
      res.status(401).json({ success: false, error: 'Unauthorized' });
      return;
    }
    try {
      const token = header.slice(7);
      (req as AuthedRequest).ledgerUser = await jwtManager.verifyAccessToken(token);
      next();
    } catch {
      res.status(401).json({ success: false, error: 'Invalid or expired token' });
    }
  };
}

// ── 저장소 연결 실패 → 503 (그 요청만 실패, 다시 시도 가능) ──────────
//
// 일반 사용자에게는 저장소 이름과 코드만 보인다 (NAS 경로·엔드포인트 같은 자세한 이유는 관리 상태 화면에).

function sendStorageUnavailable(res: Response, err: unknown, what: string): boolean {
  if (!isStorageUnavailable(err)) return false;
  res.status(503).json({
    success: false,
    code: 'STORAGE_UNAVAILABLE',
    storageCode: err.code,
    storage: err.backendName || err.backendId,
    retryable: true,
    error: `${what}: 저장소 "${err.backendName || err.backendId}"에 연결할 수 없습니다. 잠시 뒤 다시 시도하세요. (관리자는 관리 → 상태에서 이유를 볼 수 있습니다)`,
  });
  return true;
}

/** 넣을 수 없는 값이면 400 (보냈으면 true) */
function sendEntryInputError(res: Response, err: unknown): boolean {
  if (!(err instanceof EntryInputError)) return false;
  res.status(400).json({ success: false, code: 'ENTRY_INPUT', error: err.message });
  return true;
}

// ── 라우터 팩토리 ─────────────────────────────────────────────

/** 가져오기가 끝났을 때 (알림함에 결과 남기기 — 실패해도 가져오기 응답은 그대로) */
export type ImportResultHook = (
  userId: string,
  result: { inserted: number; skippedDuplicates: number; linked?: number; subscriptionMatched?: number; errors: number },
) => Promise<void> | void;

export function createLedgerRouter(
  service: LedgerService,
  jwtManager: JwtManager,
  onImported?: ImportResultHook,
): Router {
  const router = Router();
  const auth = createAuth(jwtManager);

  // raw body (CSV / 이진 파일) — 영수증 업로드 및 CSV 가져오기 엔드포인트에만 적용
  const rawBody = express.raw({ type: '*/*', limit: '10mb' });

  // ── 카테고리 ────────────────────────────────────────────────

  /** GET /api/ledger/categories */
  router.get('/categories', auth, async (req, res) => {
    try {
      const categories = await service.listCategories(uid(req));
      res.json({ success: true, data: { categories } });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  });

  /** POST /api/ledger/categories */
  router.post('/categories', auth, validateBody(CreateCategorySchema), async (req, res) => {
    try {
      const category = await service.createCategory(uid(req), req.body);
      res.status(201).json({ success: true, data: { category } });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  });

  /** PATCH /api/ledger/categories/:id */
  router.patch('/categories/:id', auth, validateBody(UpdateCategorySchema), async (req, res) => {
    try {
      const category = await service.updateCategory(uid(req), param(req, 'id'), req.body);
      if (!category) {
        res.status(404).json({ success: false, error: '카테고리를 찾을 수 없습니다.' });
        return;
      }
      res.json({ success: true, data: { category } });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  });

  /** DELETE /api/ledger/categories/:id */
  router.delete('/categories/:id', auth, async (req, res) => {
    try {
      const deleted = await service.deleteCategory(uid(req), param(req, 'id'));
      if (!deleted) {
        res.status(404).json({ success: false, error: '카테고리를 찾을 수 없습니다.' });
        return;
      }
      res.status(204).end();
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  });

  // ── 결제 수단 ────────────────────────────────────────────────

  /** GET /api/ledger/payment-methods */
  router.get('/payment-methods', auth, async (req, res) => {
    try {
      const methods = await service.listPaymentMethods(uid(req));
      res.json({ success: true, data: { methods } });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  });

  /** POST /api/ledger/payment-methods */
  router.post('/payment-methods', auth, validateBody(CreatePaymentMethodSchema), async (req, res) => {
    try {
      const method = await service.createPaymentMethod(uid(req), req.body);
      res.status(201).json({ success: true, data: { method } });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  });

  /** PATCH /api/ledger/payment-methods/:id */
  router.patch('/payment-methods/:id', auth, validateBody(UpdatePaymentMethodSchema), async (req, res) => {
    try {
      const method = await service.updatePaymentMethod(uid(req), param(req, 'id'), req.body);
      if (!method) {
        res.status(404).json({ success: false, error: '수단을 찾을 수 없습니다.' });
        return;
      }
      res.json({ success: true, data: { method } });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  });

  /** DELETE /api/ledger/payment-methods/:id */
  router.delete('/payment-methods/:id', auth, async (req, res) => {
    try {
      const deleted = await service.deletePaymentMethod(uid(req), param(req, 'id'));
      if (!deleted) {
        res.status(404).json({ success: false, error: '결제 수단을 찾을 수 없습니다.' });
        return;
      }
      res.status(204).end();
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  });

  // ── 통계 ────────────────────────────────────────────────────

  /** GET /api/ledger/summary?year=2026&month=4 */
  router.get('/summary', auth, validateQuery(SummaryQuerySchema), async (req, res) => {
    try {
      type Q = { year: number; month: number; currency?: string };
      const { year, month, currency } = (req as Request & { validatedQuery: Q }).validatedQuery;
      const summary = await service.getSummary(uid(req), year, month, { currency });
      res.json({ success: true, data: { summary } });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  });

  // ── 가계부 항목 ──────────────────────────────────────────────

  /** GET /api/ledger/entries */
  router.get('/entries', auth, validateQuery(EntryListQuerySchema), async (req, res) => {
    try {
      type Q = {
        year?: number;
        month?: number;
        type?: 'income' | 'expense';
        categoryId?: string;
        currency?: string;
        page: number;
        limit: number;
      };
      const query = (req as Request & { validatedQuery: Q }).validatedQuery;
      const result = await service.listEntries(uid(req), query);
      res.json({ success: true, data: result });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  });

  /**
   * GET /api/ledger/links/candidates?date=&amount=&currency=&days=
   * 구독 "결제됨" 확인 창의 "기존 거래에 연결" 후보 (지출, 날짜 ±days, 금액 10% 안)
   */
  router.get('/links/candidates', auth, validateQuery(CandidatesQuerySchema), async (req, res) => {
    try {
      type Q = { date: string; amount: number; currency: string; days: number };
      const q = (req as Request & { validatedQuery: Q }).validatedQuery;
      res.json({ success: true, data: { candidates: await service.linkCandidates(uid(req), q) } });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  });

  /** POST /api/ledger/entries */
  router.post('/entries', auth, validateBody(CreateEntrySchema), async (req, res) => {
    try {
      const entry = await service.createEntry(uid(req), req.body);
      res.status(201).json({ success: true, data: { entry } });
    } catch (err) {
      if (sendEntryInputError(res, err)) return;
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  });

  /** GET /api/ledger/entries/export?year=2026&month=4&type=expense */
  router.get('/entries/export', auth, validateQuery(ExportQuerySchema), async (req, res) => {
    try {
      type Q = {
        year?: number;
        month?: number;
        type?: 'income' | 'expense';
        categoryId?: string;
      };
      const query = (req as Request & { validatedQuery: Q }).validatedQuery;
      const csv = await service.exportEntriesCsv(uid(req), query);

      const now = new Date();
      const dateStr = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`;
      const filename = `ledger-${dateStr}.csv`;

      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      // UTF-8 BOM — Excel에서 한글 깨짐 방지
      res.send('\uFEFF' + csv);
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  });

  /** GET /api/ledger/entries/:id */
  router.get('/entries/:id', auth, async (req, res) => {
    try {
      const entry = await service.getEntry(uid(req), param(req, 'id'));
      if (!entry) {
        res.status(404).json({ success: false, error: '항목을 찾을 수 없습니다.' });
        return;
      }
      res.json({ success: true, data: { entry } });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  });

  /** PUT /api/ledger/entries/:id */
  router.put('/entries/:id', auth, validateBody(UpdateEntrySchema), async (req, res) => {
    try {
      const entry = await service.updateEntry(uid(req), param(req, 'id'), req.body);
      if (!entry) {
        res.status(404).json({ success: false, error: '항목을 찾을 수 없습니다.' });
        return;
      }
      res.json({ success: true, data: { entry } });
    } catch (err) {
      if (sendEntryInputError(res, err)) return;
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  });

  /** DELETE /api/ledger/entries/:id */
  router.delete('/entries/:id', auth, async (req, res) => {
    try {
      const deleted = await service.deleteEntry(uid(req), param(req, 'id'));
      if (!deleted) {
        res.status(404).json({ success: false, error: '항목을 찾을 수 없습니다.' });
        return;
      }
      res.status(204).end();
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  });

  // ── 영수증 ───────────────────────────────────────────────────

  /** POST /api/ledger/entries/:id/receipt  (Content-Type: application/octet-stream) */
  router.post('/entries/:id/receipt', auth, rawBody, async (req, res) => {
    try {
      const filename = decodeURIComponent(
        (req.headers['x-filename'] as string | undefined) ?? 'receipt.jpg',
      );
      const buf = req.body as Buffer;
      if (!Buffer.isBuffer(buf) || buf.length === 0) {
        res.status(400).json({ success: false, error: '파일 데이터가 없습니다.' });
        return;
      }
      const entry = await service.uploadReceipt(uid(req), param(req, 'id'), buf, filename);
      if (!entry) {
        res.status(404).json({ success: false, error: '항목을 찾을 수 없습니다.' });
        return;
      }
      res.json({ success: true, data: { entry } });
    } catch (err) {
      if (sendStorageUnavailable(res, err, '영수증을 저장하지 못했습니다')) return;
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  });

  /** GET /api/ledger/entries/:id/receipt */
  router.get('/entries/:id/receipt', auth, async (req, res) => {
    try {
      const receipt = await service.getReceipt(uid(req), param(req, 'id'));
      if (!receipt) {
        res.status(404).json({ success: false, error: '영수증이 없습니다.' });
        return;
      }
      // 금융 자료 — 공용 캐시에 남기지 않는다
      res.set('Cache-Control', 'private, no-store');
      res.type(receipt.extension);
      res.send(receipt.data);
    } catch (err) {
      if (sendStorageUnavailable(res, err, '영수증을 열지 못했습니다')) return;
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  });

  /** DELETE /api/ledger/entries/:id/receipt */
  router.delete('/entries/:id/receipt', auth, async (req, res) => {
    try {
      const entry = await service.deleteReceipt(uid(req), param(req, 'id'));
      if (!entry) {
        res.status(404).json({ success: false, error: '항목을 찾을 수 없습니다.' });
        return;
      }
      res.json({ success: true, data: { entry } });
    } catch (err) {
      if (sendStorageUnavailable(res, err, '영수증을 지우지 못했습니다')) return;
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  });

  // ── CSV 가져오기 ─────────────────────────────────────────────

  /**
   * POST /api/ledger/import/preview
   * Body: raw CSV bytes (application/octet-stream)
   * Header: X-Override-Mapping (optional JSON ImportMapping)
   */
  router.post('/import/preview', auth, rawBody, async (req, res) => {
    try {
      const buf = req.body as Buffer;
      if (!Buffer.isBuffer(buf) || buf.length === 0) {
        res.status(400).json({ success: false, error: 'CSV 파일 데이터가 없습니다.' });
        return;
      }

      let overrideMapping = undefined;
      const mappingHeader = req.headers['x-override-mapping'];
      if (mappingHeader) {
        try {
          const parsed = parseHeaderJson(mappingHeader);
          const result = ImportMappingSchema.safeParse(parsed);
          if (result.success) overrideMapping = result.data;
        } catch {
          // 잘못된 JSON 무시
        }
      }

      // ?currency= : 처음 미리보기(아직 매핑이 없을 때) 파일 통화
      const q = typeof req.query['currency'] === 'string' ? req.query['currency'].toUpperCase() : undefined;
      const currencyHint = q && (CURRENCIES as readonly string[]).includes(q) ? q : undefined;
      const preview = await service.importPreview(uid(req), buf, overrideMapping, currencyHint);
      res.json({ success: true, data: preview });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  });

  /**
   * POST /api/ledger/import/commit
   * Body: multipart 아닌 JSON { mapping, skipDuplicates } + raw CSV in header X-Csv-Data (base64)
   * — 단순화를 위해 preview와 동일하게 raw bytes body + JSON header로 처리
   *
   * 실제 구현: body = CSV bytes, X-Import-Mapping = JSON string
   */
  router.post('/import/commit', auth, rawBody, async (req, res) => {
    try {
      const buf = req.body as Buffer;
      if (!Buffer.isBuffer(buf) || buf.length === 0) {
        res.status(400).json({ success: false, error: 'CSV 파일 데이터가 없습니다.' });
        return;
      }

      const mappingHeader = req.headers['x-import-mapping'];
      if (!mappingHeader) {
        res.status(400).json({ success: false, error: 'X-Import-Mapping 헤더가 필요합니다.' });
        return;
      }

      let body: unknown;
      try {
        body = parseHeaderJson(mappingHeader);
      } catch {
        res.status(400).json({ success: false, error: 'X-Import-Mapping JSON 파싱 오류' });
        return;
      }

      const parsed = ImportCommitSchema.safeParse(body);
      if (!parsed.success) {
        res.status(400).json({ success: false, error: parsed.error.flatten() });
        return;
      }

      const result = await service.importCommit(
        uid(req),
        buf,
        parsed.data.mapping,
        parsed.data.skipDuplicates,
        parsed.data.decisions ?? [],
      );
      res.json({ success: true, data: result });
      try {
        await onImported?.(uid(req), result);
      } catch {
        /* 알림 실패는 가져오기 결과를 바꾸지 않는다 */
      }
    } catch (err) {
      if (err instanceof ImportDecisionError) {
        res.status(400).json({ success: false, code: 'IMPORT_DECISION', error: err.message });
        return;
      }
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  });

  return router;
}
