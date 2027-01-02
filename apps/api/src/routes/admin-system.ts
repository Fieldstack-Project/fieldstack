import path from 'node:path';

import { Router, type RequestHandler } from 'express';
import { z } from 'zod';

import type { AppServices } from '../app';
import { checkCurrentDataDir } from '../config/data-dir-check';
import { MAX_KEY_LENGTH } from '../integrations/service';
import { log } from '../middleware/logger';
import { resolveModulesDir } from '../modules-dir';
import { pinStepUp } from '../security/pin-step-up';
import { buildSystemStatus, type RuntimeInfoSource } from '../system-status';

// ── 관리 상태 화면 · 외부 API 연동 (관리자만) ───────────────────
//
// GET    /admin/system/status               상태 한 번에 (비밀값 없음)
// GET    /admin/integrations                외부 API 연동 목록
// PATCH  /admin/integrations/:id            { paused?, limit?: 숫자|null(한도 없음), period?: 'day'|'month' }
// PUT    /admin/integrations/:id/key        { key } — 저장만 하고 다시 돌려주지 않음 (끝자리 모양만)
// DELETE /admin/integrations/:id/key
// POST   /admin/integrations/:id/check      연결 확인 (요청 수에 들어감)

const IdParam = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);

const PatchBody = z
  .object({
    paused: z.boolean().optional(),
    limit: z.number().int().min(0).max(1_000_000_000).nullable().optional(),
    period: z.enum(['day', 'month']).optional(),
  })
  .refine((d) => d.paused !== undefined || d.limit !== undefined || d.period !== undefined, {
    message: '바꿀 값이 없습니다 (paused·limit·period)',
  });

const KeyBody = z.object({ key: z.string().trim().min(1).max(MAX_KEY_LENGTH) });

/** 런타임 정보가 없을 때(앱만 만든 시험) 쓰는 기본값 */
function fallbackInfo(services: AppServices): RuntimeInfoSource {
  return {
    status: () => ({ installed: true, ready: true, state: 'ready' }),
    dbHealth: async () => {
      try {
        await services.db.query('SELECT 1');
        return { status: 'ok' };
      } catch {
        return { status: 'error', code: 'DB_ERROR' };
      }
    },
    startedAt: new Date(Date.now() - Math.round(process.uptime() * 1000)).toISOString(),
    listenInfo: null,
    recheckDataDir: checkCurrentDataDir,
    runtimeDeps: {
      coreMigrationsDir: path.join(__dirname, '..', 'migrations', 'core'),
      modulesDir: resolveModulesDir(),
      env: process.env,
    },
  };
}

export function createAdminSystemRouter(
  services: AppServices,
  adminGuard: RequestHandler,
  info: RuntimeInfoSource = fallbackInfo(services),
): Router {
  const router = Router();

  router.get('/system/status', adminGuard, async (_req, res) => {
    try {
      res.json({ success: true, data: await buildSystemStatus(services, info) });
    } catch (err) {
      log.error('admin', 'system status failed', err);
      res.status(500).json({ success: false, error: '상태를 모으지 못했습니다. 서버 로그를 확인하세요.' });
    }
  });

  router.get('/integrations', adminGuard, async (_req, res) => {
    try {
      res.json({ success: true, data: { integrations: await services.integrations.list(), keySource: services.integrations.keySource } });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  });

  /** :id 확인 — 모르는 연동이면 404 */
  const withId = (handler: (id: string, req: Parameters<RequestHandler>[0], res: Parameters<RequestHandler>[1]) => Promise<void>): RequestHandler =>
    async (req, res) => {
      const parsed = IdParam.safeParse(req.params['id']);
      if (!parsed.success || !services.integrations.has(parsed.data)) {
        res.status(404).json({ success: false, code: 'INTEGRATION_UNKNOWN', error: '알 수 없는 연동입니다.' });
        return;
      }
      try {
        await handler(parsed.data, req, res);
      } catch (err) {
        res.status(400).json({ success: false, error: (err as Error).message });
      }
    };

  router.patch(
    '/integrations/:id',
    adminGuard,
    withId(async (id, req, res) => {
      const parsed = PatchBody.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ success: false, error: parsed.error.flatten() });
        return;
      }
      const { paused, limit, period } = parsed.data;
      const together = services.integrations.switchedWith(id);
      if (paused !== undefined) for (const each of together) await services.integrations.update(each, { paused });
      await services.integrations.update(id, {
        ...(limit !== undefined ? { limit } : {}),
        ...(period !== undefined ? { period } : {}),
      });
      const parts = [
        paused !== undefined ? (paused ? '멈춤' : '다시 켬') : null,
        limit !== undefined ? `한도 ${limit === null ? '없음' : limit}` : null,
        period !== undefined ? `기간 ${period}` : null,
      ].filter(Boolean);
      await services.audit.recordFor(req, { action: 'admin.integration.update', target: `integration:${(paused !== undefined ? together : [id]).join(',')}`, detail: parts.join(', ') || null });
      res.json({ success: true, data: await services.integrations.status(id) });
    }),
  );

  router.put(
    '/integrations/:id/key',
    adminGuard,
    withId(async (id, req, res) => {
      const parsed = KeyBody.safeParse(req.body);
      if (!parsed.success) {
        // 입력 값을 오류에 담지 않는다 (키가 응답에 섞이지 않게)
        res.status(400).json({ success: false, error: `키는 1~${MAX_KEY_LENGTH}자여야 합니다.` });
        return;
      }
      // 연동 키 넣기는 PIN 확인 (키를 쓰지 않는 연동이면 PIN을 묻기 전에 거절)
      if (!services.integrations.usesKey(id)) throw new Error('이 연동은 API 키를 쓰지 않습니다.');
      if (!(await pinStepUp(services, req, res))) return;
      await services.integrations.setKey(id, parsed.data.key);
      // 키 값은 남기지 않는다
      await services.audit.recordFor(req, { action: 'admin.integration.key_set', target: `integration:${id}` });
      res.json({ success: true, data: await services.integrations.status(id) });
    }),
  );

  router.delete(
    '/integrations/:id/key',
    adminGuard,
    withId(async (id, req, res) => {
      if (!services.integrations.usesKey(id)) throw new Error('이 연동은 API 키를 쓰지 않습니다.');
      if (!(await pinStepUp(services, req, res))) return;
      await services.integrations.setKey(id, null);
      await services.audit.recordFor(req, { action: 'admin.integration.key_remove', target: `integration:${id}` });
      res.json({ success: true, data: await services.integrations.status(id) });
    }),
  );

  router.post(
    '/integrations/:id/check',
    adminGuard,
    withId(async (id, _req, res) => {
      const result = await services.integrations.check(id);
      res.json({ success: true, data: { ...result, integration: await services.integrations.status(id) } });
    }),
  );

  return router;
}
