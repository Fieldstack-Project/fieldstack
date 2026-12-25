import { Router, type RequestHandler } from 'express';
import { z } from 'zod';

import type { AppServices } from '../app';
import { AUDIT_ACTIONS, AUDIT_CATEGORIES, isAuditAction, isAuditCategory } from '../audit/actions';
import { AUDIT_MAX_PAGE_SIZE } from '../audit/service';

// ── 감사 로그 (관리자만) ───────────────────────────────────────
//
// GET /admin/audit           최신순 목록 ?page=1&pageSize=50&action=&category=&actor=&from=&to=&result=
//                            from·to는 ISO 시각 (to는 그 시각 전까지). actor는 이메일 일부 또는 사용자 id.
// GET /admin/audit/actions   동작·분류 이름 (거르기 목록) + 보관 기간

const Query = z.object({
  page: z.coerce.number().int().min(1).max(100_000).optional(),
  pageSize: z.coerce.number().int().min(1).max(AUDIT_MAX_PAGE_SIZE).optional(),
  action: z.string().refine(isAuditAction, '알 수 없는 동작').optional(),
  category: z.string().refine(isAuditCategory, '알 수 없는 분류').optional(),
  actor: z.string().trim().max(320).optional(),
  from: z.string().datetime({ offset: true }).optional(),
  to: z.string().datetime({ offset: true }).optional(),
  result: z.enum(['success', 'failure']).optional(),
});

export function createAdminAuditRouter(services: AppServices, adminGuard: RequestHandler): Router {
  const router = Router();

  router.get('/audit/actions', adminGuard, (_req, res) => {
    res.json({
      success: true,
      data: {
        actions: Object.entries(AUDIT_ACTIONS).map(([action, def]) => ({ action, ...def })),
        categories: Object.entries(AUDIT_CATEGORIES).map(([category, label]) => ({ category, label })),
        retentionDays: services.audit.retentionDays,
      },
    });
  });

  router.get('/audit', adminGuard, async (req, res) => {
    const parsed = Query.safeParse(req.query);
    if (!parsed.success) {
      const fields = [...new Set(parsed.error.issues.map((i) => i.path.join('.')))];
      res.status(400).json({ success: false, code: 'AUDIT_INVALID', error: `거르기 값을 확인하세요: ${fields.join(', ')}` });
      return;
    }
    const q = parsed.data;
    try {
      const page = await services.audit.list({
        ...(q.page !== undefined ? { page: q.page } : {}),
        ...(q.pageSize !== undefined ? { pageSize: q.pageSize } : {}),
        ...(q.action && isAuditAction(q.action) ? { action: q.action } : {}),
        ...(q.category && isAuditCategory(q.category) ? { category: q.category } : {}),
        ...(q.actor ? { actor: q.actor } : {}),
        ...(q.from ? { from: q.from } : {}),
        ...(q.to ? { to: q.to } : {}),
        ...(q.result ? { result: q.result } : {}),
      });
      res.json({ success: true, data: page });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  });

  return router;
}
