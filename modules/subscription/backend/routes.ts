import express, { Router } from 'express';
import type { NextFunction, Request, Response } from 'express';

import { PaymentError, type PaymentService } from './payments.js';
import type { RatesLike, SubscriptionService } from './service.js';
import {
  confirmPaymentSchema,
  createHistoryEventSchema,
  createNoteSchema,
  createSubscriptionSchema,
  dueDateSchema,
  monthQuerySchema,
  rangeQuerySchema,
  updateSubscriptionSchema,
} from './validation.js';

/** express 5 형식에서 경로 값은 string | string[] — 하나로 */
function param(req: Request, name: string): string {
  const v = (req.params as Record<string, string | string[] | undefined>)[name];
  return Array.isArray(v) ? v[0] ?? '' : v ?? '';
}

function sendPaymentError(res: Response, err: unknown): void {
  if (err instanceof PaymentError) {
    res.status(err.status).json({ success: false, code: err.code, error: err.message });
    return;
  }
  res.status(500).json({ success: false, error: 'Internal server error' });
}

const CURRENCY_QUERY = new Set(['KRW', 'USD', 'EUR', 'JPY', 'GBP']);
import { ImportFileError, parseSubscriptionFile } from './file-import.js';

/** 지원하지 않는 형식·깨진 파일은 400, 그 밖의 오류는 500 */
function sendImportError(res: Response, err: unknown): void {
  const status = err instanceof ImportFileError ? 400 : 500;
  res.status(status).json({ success: false, error: (err as Error).message });
}

type JwtManager = {
  verifyAccessToken(token: string): Promise<{ userId: string; email: string }>;
};

type AuthRequest = Request & { userId: string };

// ── 인증 미들웨어 ─────────────────────────────────────────────────

function makeAuth(jwtManager: JwtManager) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const header = req.headers['authorization'];
    if (!header?.startsWith('Bearer ')) {
      res.status(401).json({ success: false, error: 'Unauthorized' });
      return;
    }
    try {
      const token = header.slice(7);
      const payload = await jwtManager.verifyAccessToken(token);
      (req as AuthRequest).userId = payload.userId;
      next();
    } catch {
      res.status(401).json({ success: false, error: 'Unauthorized' });
    }
  };
}

/** 가져오기가 끝났을 때 (알림함에 결과 남기기 — 실패해도 가져오기 응답은 그대로) */
export type ImportResultHook = (
  userId: string,
  result: { file: string; imported: number; skipped: number; errors: number },
) => Promise<void> | void;

export function createSubscriptionRouter(
  service: SubscriptionService,
  jwtManager: JwtManager,
  onImported?: ImportResultHook,
  extras: { payments?: PaymentService; rates?: RatesLike } = {},
): Router {
  const router = Router();
  const auth = makeAuth(jwtManager);
  const rawBody = express.raw({ type: '*/*', limit: '10mb' });

  // ── 구독 목록 / 생성 ──────────────────────────────────────────
  router.get('/services', auth, async (req, res) => {
    try {
      const userId = (req as AuthRequest).userId;
      const items = await service.findAll(userId);
      res.json({ success: true, data: items });
    } catch {
      res.status(500).json({ success: false, error: 'Internal server error' });
    }
  });

  router.post('/services', auth, async (req, res) => {
    try {
      const userId = (req as AuthRequest).userId;
      const parsed = createSubscriptionSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ success: false, error: parsed.error.message });
        return;
      }
      const sub = await service.create(userId, parsed.data);
      res.status(201).json({ success: true, data: sub });
    } catch {
      res.status(500).json({ success: false, error: 'Internal server error' });
    }
  });

  // ── 구독 상세 / 수정 / 삭제 ──────────────────────────────────
  router.get('/services/:id', auth, async (req, res) => {
    try {
      const userId = (req as AuthRequest).userId;
      const sub = await service.findById(userId, param(req, 'id'));
      if (!sub) { res.status(404).json({ success: false, error: 'Not found' }); return; }
      res.json({ success: true, data: sub });
    } catch {
      res.status(500).json({ success: false, error: 'Internal server error' });
    }
  });

  router.put('/services/:id', auth, async (req, res) => {
    try {
      const userId = (req as AuthRequest).userId;
      const parsed = updateSubscriptionSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ success: false, error: parsed.error.message });
        return;
      }
      const sub = await service.update(userId, param(req, 'id'), parsed.data);
      if (!sub) { res.status(404).json({ success: false, error: 'Not found' }); return; }
      res.json({ success: true, data: sub });
    } catch {
      res.status(500).json({ success: false, error: 'Internal server error' });
    }
  });

  router.delete('/services/:id', auth, async (req, res) => {
    try {
      const userId = (req as AuthRequest).userId;
      const ok = await service.delete(userId, param(req, 'id'));
      if (!ok) { res.status(404).json({ success: false, error: 'Not found' }); return; }
      res.json({ success: true });
    } catch {
      res.status(500).json({ success: false, error: 'Internal server error' });
    }
  });

  // ── 요약 통계 ─────────────────────────────────────────────────
  router.get('/summary', auth, async (req, res) => {
    try {
      const userId = (req as AuthRequest).userId;
      const q = String(req.query['currency'] ?? '').toUpperCase();
      const summary = await service.getSummary(userId, { currency: CURRENCY_QUERY.has(q) ? q : 'KRW', rates: extras.rates });
      res.json({ success: true, data: summary });
    } catch {
      res.status(500).json({ success: false, error: 'Internal server error' });
    }
  });

  // ── 히스토리 이벤트 ───────────────────────────────────────────
  router.post('/services/:id/history', auth, async (req, res) => {
    try {
      const userId = (req as AuthRequest).userId;
      const parsed = createHistoryEventSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ success: false, error: parsed.error.message });
        return;
      }
      const event = await service.addHistoryEvent(userId, param(req, 'id'), parsed.data);
      res.status(201).json({ success: true, data: event });
    } catch (err) {
      const isForbidden = err instanceof Error && err.message === 'Forbidden';
      res.status(isForbidden ? 404 : 500).json({ success: false, error: 'Not found' });
    }
  });

  router.delete('/services/:id/history/:historyId', auth, async (req, res) => {
    try {
      const userId = (req as AuthRequest).userId;
      const ok = await service.deleteHistoryEvent(userId, param(req, 'id'), param(req, 'historyId'));
      if (!ok) { res.status(404).json({ success: false, error: 'Not found' }); return; }
      res.json({ success: true });
    } catch (err) {
      const isForbidden = err instanceof Error && err.message === 'Forbidden';
      res.status(isForbidden ? 404 : 500).json({ success: false, error: 'Not found' });
    }
  });

  router.get('/services/:id/history', auth, async (req, res) => {
    try {
      const userId = (req as AuthRequest).userId;
      const sub = await service.findById(userId, param(req, 'id'));
      if (!sub) { res.status(404).json({ success: false, error: 'Not found' }); return; }
      const history = await service.getHistory(param(req, 'id'));
      res.json({ success: true, data: history });
    } catch {
      res.status(500).json({ success: false, error: 'Internal server error' });
    }
  });

  // ── 메모 ──────────────────────────────────────────────────────
  router.get('/services/:id/notes', auth, async (req, res) => {
    try {
      const userId = (req as AuthRequest).userId;
      const sub = await service.findById(userId, param(req, 'id'));
      if (!sub) { res.status(404).json({ success: false, error: 'Not found' }); return; }
      const notes = await service.getNotes(param(req, 'id'));
      res.json({ success: true, data: notes });
    } catch {
      res.status(500).json({ success: false, error: 'Internal server error' });
    }
  });

  router.post('/services/:id/notes', auth, async (req, res) => {
    try {
      const userId = (req as AuthRequest).userId;
      const sub = await service.findById(userId, param(req, 'id'));
      if (!sub) { res.status(404).json({ success: false, error: 'Not found' }); return; }
      const parsed = createNoteSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ success: false, error: parsed.error.message });
        return;
      }
      const note = await service.addNote(param(req, 'id'), parsed.data);
      res.status(201).json({ success: true, data: note });
    } catch {
      res.status(500).json({ success: false, error: 'Internal server error' });
    }
  });

  router.delete('/services/:id/notes/:noteId', auth, async (req, res) => {
    try {
      const userId = (req as AuthRequest).userId;
      const sub = await service.findById(userId, param(req, 'id'));
      if (!sub) { res.status(404).json({ success: false, error: 'Not found' }); return; }
      const ok = await service.deleteNote(param(req, 'id'), param(req, 'noteId'));
      if (!ok) { res.status(404).json({ success: false, error: 'Not found' }); return; }
      res.json({ success: true });
    } catch {
      res.status(500).json({ success: false, error: 'Internal server error' });
    }
  });

  // ── 상태 이력 ─────────────────────────────────────────────────
  router.get('/services/:id/status-history', auth, async (req, res) => {
    try {
      const userId = (req as AuthRequest).userId;
      const sub = await service.findById(userId, param(req, 'id'));
      if (!sub) { res.status(404).json({ success: false, error: 'Not found' }); return; }
      const history = await service.getStatusHistory(param(req, 'id'));
      res.json({ success: true, data: history });
    } catch {
      res.status(500).json({ success: false, error: 'Internal server error' });
    }
  });

  // ── 누적 결제 금액 ────────────────────────────────────────────
  router.get('/services/:id/cumulative', auth, async (req, res) => {
    try {
      const userId = (req as AuthRequest).userId;
      const result = await service.getCumulative(userId, param(req, 'id'));
      if (!result) { res.status(404).json({ success: false, error: 'Not found' }); return; }
      res.json({ success: true, data: result });
    } catch {
      res.status(500).json({ success: false, error: 'Internal server error' });
    }
  });

  // ── 결제 예정 / 확정 / 캘린더 (단계 14) ─────────────────────────
  //
  // 예정일이 됐다고 지출을 만들지 않는다. "결제됨"(confirm) 또는 가계부 CSV 매칭 때만 결제가 확정되고,
  // 같은 (구독, 예정일)은 한 번만 남는다.
  const payments = extras.payments;
  if (payments) {
    router.get('/payments', auth, async (req, res) => {
      const parsed = rangeQuerySchema.safeParse(req.query);
      if (!parsed.success) { res.status(400).json({ success: false, error: parsed.error.message }); return; }
      try {
        const list = await payments.listOccurrences((req as AuthRequest).userId, parsed.data.from, parsed.data.to);
        res.json({ success: true, data: list });
      } catch (err) { sendPaymentError(res, err); }
    });

    router.get('/payments/pending', auth, async (req, res) => {
      try {
        res.json({ success: true, data: await payments.pending((req as AuthRequest).userId) });
      } catch (err) { sendPaymentError(res, err); }
    });

    router.get('/calendar', auth, async (req, res) => {
      const parsed = monthQuerySchema.safeParse(req.query);
      if (!parsed.success) { res.status(400).json({ success: false, error: parsed.error.message }); return; }
      try {
        const data = await payments.calendar((req as AuthRequest).userId, parsed.data.month, parsed.data.currency ?? 'KRW');
        res.json({ success: true, data });
      } catch (err) { sendPaymentError(res, err); }
    });

    router.post('/services/:id/payments/confirm', auth, async (req, res) => {
      const parsed = confirmPaymentSchema.safeParse(req.body);
      if (!parsed.success) { res.status(400).json({ success: false, error: parsed.error.message }); return; }
      try {
        const result = await payments.confirm((req as AuthRequest).userId, param(req, 'id'), parsed.data);
        res.json({ success: true, data: result });
      } catch (err) { sendPaymentError(res, err); }
    });

    router.post('/services/:id/payments/skip', auth, async (req, res) => {
      const parsed = dueDateSchema.safeParse(req.body);
      if (!parsed.success) { res.status(400).json({ success: false, error: parsed.error.message }); return; }
      try {
        res.json({ success: true, data: await payments.skip((req as AuthRequest).userId, param(req, 'id'), parsed.data.dueDate) });
      } catch (err) { sendPaymentError(res, err); }
    });

    router.post('/services/:id/payments/undo', auth, async (req, res) => {
      const parsed = dueDateSchema.safeParse(req.body);
      if (!parsed.success) { res.status(400).json({ success: false, error: parsed.error.message }); return; }
      try {
        res.json({ success: true, data: await payments.undo((req as AuthRequest).userId, param(req, 'id'), parsed.data.dueDate) });
      } catch (err) { sendPaymentError(res, err); }
    });

    router.get('/services/:id/payments/candidates', auth, async (req, res) => {
      const parsed = dueDateSchema.safeParse(req.query);
      if (!parsed.success) { res.status(400).json({ success: false, error: parsed.error.message }); return; }
      const amount = req.query['amount'] !== undefined ? Number(req.query['amount']) : undefined;
      const currency = typeof req.query['currency'] === 'string' ? req.query['currency'].toUpperCase() : undefined;
      const date = typeof req.query['date'] === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query['date']) ? req.query['date'] : undefined;
      try {
        const data = await payments.ledgerCandidates((req as AuthRequest).userId, param(req, 'id'), parsed.data.dueDate, {
          amount: amount !== undefined && Number.isFinite(amount) && amount > 0 ? amount : undefined,
          currency: currency && CURRENCY_QUERY.has(currency) ? currency : undefined,
          date,
        });
        res.json({ success: true, data });
      } catch (err) { sendPaymentError(res, err); }
    });
  }

  // ── 파일 가져오기 ─────────────────────────────────────────────

  /**
   * POST /api/subscription/import/preview
   * Body: raw file bytes (CSV / XLSX — 예전 .xls는 400과 안내 메시지)
   * Header: X-Filename — 확장자 판별에 사용 (예: subscriptions.csv)
   */
  router.post('/import/preview', auth, rawBody, async (req, res) => {
    try {
      const buf = req.body as Buffer;
      if (!Buffer.isBuffer(buf) || buf.length === 0) {
        res.status(400).json({ success: false, error: '파일 데이터가 없습니다.' });
        return;
      }

      const filename = decodeURIComponent(
        (req.headers['x-filename'] as string | undefined) ?? 'import.csv',
      );
      const ext = filename.split('.').pop()?.toLowerCase() ?? 'csv';

      const result = await parseSubscriptionFile(buf, ext);
      res.json({ success: true, data: result });
    } catch (err) {
      sendImportError(res, err);
    }
  });

  /**
   * POST /api/subscription/import/commit
   * Body: raw file bytes
   * Header: X-Filename — 확장자 판별
   */
  router.post('/import/commit', auth, rawBody, async (req, res) => {
    try {
      const userId = (req as AuthRequest).userId;
      const buf = req.body as Buffer;
      if (!Buffer.isBuffer(buf) || buf.length === 0) {
        res.status(400).json({ success: false, error: '파일 데이터가 없습니다.' });
        return;
      }

      const filename = decodeURIComponent(
        (req.headers['x-filename'] as string | undefined) ?? 'import.csv',
      );
      const ext = filename.split('.').pop()?.toLowerCase() ?? 'csv';

      const { rows, errors } = await parseSubscriptionFile(buf, ext);

      let imported = 0;
      for (const row of rows) {
        const parsed = createSubscriptionSchema.safeParse(row);
        if (parsed.success) {
          await service.create(userId, parsed.data);
          imported++;
        }
      }

      res.json({ success: true, data: { imported, skipped: rows.length - imported, errors } });
      try {
        await onImported?.(userId, { file: filename, imported, skipped: rows.length - imported, errors: errors.length });
      } catch {
        /* 알림 실패는 가져오기 결과를 바꾸지 않는다 */
      }
    } catch (err) {
      sendImportError(res, err);
    }
  });

  return router;
}
