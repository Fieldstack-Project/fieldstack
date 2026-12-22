import { Router } from 'express';
import { z } from 'zod';

import type { AppServices } from '../app';
import { requireAuth } from '../middleware/require-auth';
import { NotificationError } from '../notifications/service';

// ── 알림함 API (로그인한 사용자 자기 것만) ─────────────────────────
//
// GET    /core/notifications?audience=user|admin&unread=1&limit=100  목록 + 안 읽은 수
// GET    /core/notifications/unread-count                           { total, admin }
// POST   /core/notifications/read        { ids?: string[] }          읽음 (ids 없으면 전부)
// POST   /core/notifications/:id/unread                             안 읽음으로
// DELETE /core/notifications/:id                                    하나 지우기
// POST   /core/notifications/clear       { which: 'read' | 'all' }   여러 개 지우기
// GET    /core/notifications/prefs                                  이벤트별 켜기/끄기
// PUT    /core/notifications/prefs       { prefs: [{event, enabled}] }
//
// 관리자 알림은 알릴 때 관리자 계정마다 따로 넣으므로 여기서도 user_id 로만 고른다
// (관리자 권한을 잃은 뒤 남은 관리자 알림은 목록에서 빠진다 — 아래 audience 거름).

const ListQuery = z.object({
  audience: z.enum(['user', 'admin']).optional(),
  unread: z.enum(['0', '1']).optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
});

const ReadBody = z.object({ ids: z.array(z.string().min(1).max(64)).max(500).optional() });
const ClearBody = z.object({ which: z.enum(['read', 'all']) });
const PrefsBody = z.object({
  prefs: z.array(z.object({ event: z.string().min(1).max(64), enabled: z.boolean() })).min(1).max(100),
});

export function createNotificationsRouter(services: AppServices): Router {
  const router = Router();
  const auth = requireAuth(services.jwtManager);
  const n = services.notifications;

  router.use(auth);

  router.get('/', async (req, res, next) => {
    try {
      const q = ListQuery.safeParse(req.query);
      if (!q.success) {
        res.status(400).json({ success: false, code: 'INVALID', error: '목록 조건이 올바르지 않습니다.' });
        return;
      }
      const userId = req.auth!.userId;
      const admin = await services.userAuth.isUserAdmin(userId);
      // 관리자가 아니면 관리자 알림은 보이지 않는다 (권한을 잃은 경우)
      const audience = admin ? q.data.audience : 'user';
      const [items, unread] = await Promise.all([
        n.list(userId, {
          ...(audience ? { audience } : {}),
          unreadOnly: q.data.unread === '1',
          ...(q.data.limit ? { limit: q.data.limit } : {}),
        }),
        n.unreadCount(userId),
      ]);
      res.json({
        success: true,
        data: { items, unread: admin ? unread : { total: unread.total - unread.admin, admin: 0 }, isAdmin: admin },
      });
    } catch (err) {
      next(err);
    }
  });

  router.get('/unread-count', async (req, res, next) => {
    try {
      const userId = req.auth!.userId;
      const admin = await services.userAuth.isUserAdmin(userId);
      const unread = await n.unreadCount(userId);
      res.json({ success: true, data: admin ? unread : { total: unread.total - unread.admin, admin: 0 } });
    } catch (err) {
      next(err);
    }
  });

  router.post('/read', async (req, res, next) => {
    try {
      const b = ReadBody.safeParse(req.body ?? {});
      if (!b.success) {
        res.status(400).json({ success: false, code: 'INVALID', error: '읽음 표시할 알림이 올바르지 않습니다.' });
        return;
      }
      const changed = await n.markRead(req.auth!.userId, b.data.ids);
      res.json({ success: true, data: { changed } });
    } catch (err) {
      next(err);
    }
  });

  router.post('/clear', async (req, res, next) => {
    try {
      const b = ClearBody.safeParse(req.body ?? {});
      if (!b.success) {
        res.status(400).json({ success: false, code: 'INVALID', error: "which 는 'read' 또는 'all' 입니다." });
        return;
      }
      const removed = await n.clear(req.auth!.userId, b.data.which);
      res.json({ success: true, data: { removed } });
    } catch (err) {
      next(err);
    }
  });

  router.get('/prefs', async (req, res, next) => {
    try {
      res.json({ success: true, data: { prefs: await n.prefs(req.auth!.userId) } });
    } catch (err) {
      next(err);
    }
  });

  router.put('/prefs', async (req, res, next) => {
    try {
      const b = PrefsBody.safeParse(req.body ?? {});
      if (!b.success) {
        res.status(400).json({ success: false, code: 'INVALID', error: '알림 설정이 올바르지 않습니다.' });
        return;
      }
      res.json({ success: true, data: { prefs: await n.setPrefs(req.auth!.userId, b.data.prefs) } });
    } catch (err) {
      if (err instanceof NotificationError) {
        res.status(400).json({ success: false, code: err.code, error: err.message });
        return;
      }
      next(err);
    }
  });

  router.post('/:id/unread', async (req, res, next) => {
    try {
      const ok = await n.markUnread(req.auth!.userId, req.params['id'] ?? '');
      if (!ok) {
        res.status(404).json({ success: false, code: 'NOT_FOUND', error: '알림을 찾을 수 없습니다.' });
        return;
      }
      res.json({ success: true, data: { id: req.params['id'] } });
    } catch (err) {
      next(err);
    }
  });

  router.delete('/:id', async (req, res, next) => {
    try {
      const ok = await n.remove(req.auth!.userId, req.params['id'] ?? '');
      if (!ok) {
        res.status(404).json({ success: false, code: 'NOT_FOUND', error: '알림을 찾을 수 없습니다.' });
        return;
      }
      res.json({ success: true, data: { id: req.params['id'] } });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
