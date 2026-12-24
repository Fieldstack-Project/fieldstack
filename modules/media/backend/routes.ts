import express, { Router } from 'express';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { z } from 'zod';

import { isStorageUnavailable } from './file-store.js';
import { MediaError, POSTER_MAX_BYTES, type MediaService } from './service.js';
import {
  ID_PATTERN,
  categorySchema,
  createEntrySchema,
  createLinkSchema,
  createOwnedSchema,
  createRunSchema,
  createWorkSchema,
  listQuerySchema,
  nextEpisodeSchema,
  reviewSchema,
  setStatusSchema,
  updateCategorySchema,
  updateEntrySchema,
  updateLinkSchema,
  updateOwnedSchema,
  updateRunSchema,
  updateWorkSchema,
} from './validation.js';

type JwtManager = {
  verifyAccessToken(token: string): Promise<{ userId: string; email: string }>;
};

type AuthRequest = Request & { userId: string };

function makeAuth(jwtManager: JwtManager): RequestHandler {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const header = req.headers['authorization'];
    if (!header?.startsWith('Bearer ')) {
      res.status(401).json({ success: false, error: 'Unauthorized' });
      return;
    }
    try {
      const payload = await jwtManager.verifyAccessToken(header.slice(7));
      (req as AuthRequest).userId = payload.userId;
      next();
    } catch {
      res.status(401).json({ success: false, error: 'Unauthorized' });
    }
  };
}

function uid(req: Request): string {
  return (req as AuthRequest).userId;
}

/** 경로의 ID (UUID 가 아니면 null → 404, PostgreSQL UUID 형 오류로 500 이 나지 않게) */
function idOf(req: Request, name = 'id'): string | null {
  const v = (req.params as Record<string, string | string[] | undefined>)[name];
  const s = Array.isArray(v) ? v[0] : v;
  return s && ID_PATTERN.test(s) ? s.toLowerCase() : null;
}

function notFound(res: Response, what = '찾을 수 없습니다.'): void {
  res.status(404).json({ success: false, code: 'NOT_FOUND', error: what });
}

function parseBody<S extends z.ZodType>(schema: S, req: Request, res: Response): z.infer<S> | null {
  const parsed = schema.safeParse(req.body ?? {});
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    res.status(400).json({ success: false, code: 'INVALID_INPUT', error: first ? `${first.path.join('.') || '입력'}: ${first.message}` : '입력이 올바르지 않습니다.' });
    return null;
  }
  return parsed.data;
}

function sendError(res: Response, err: unknown, what: string): void {
  if (err instanceof MediaError) {
    res.status(err.status).json({ success: false, code: err.code, error: err.message });
    return;
  }
  if (isStorageUnavailable(err)) {
    res.status(503).json({
      success: false,
      code: 'STORAGE_UNAVAILABLE',
      storageCode: err.code,
      storage: err.backendName || err.backendId,
      retryable: true,
      error: `${what}: 저장소 "${err.backendName || err.backendId}"에 연결할 수 없습니다. 잠시 뒤 다시 시도하세요.`,
    });
    return;
  }
  if (err instanceof Error && err.name === 'StorageNotFoundError') {
    res.status(404).json({ success: false, code: 'FILE_NOT_FOUND', error: '파일이 저장소에 없습니다.' });
    return;
  }
  res.status(500).json({ success: false, error: 'Internal server error' });
}

/** 비동기 처리기 — 오류는 sendError 로 */
function handle(what: string, fn: (req: Request, res: Response) => Promise<void>): RequestHandler {
  return (req, res) => {
    fn(req, res).catch((err: unknown) => sendError(res, err, what));
  };
}

export function createMediaRouter(service: MediaService, jwtManager: JwtManager): Router {
  const router = Router();
  router.use(makeAuth(jwtManager));
  // 개인 기록 — 브라우저·서비스 워커 공용 캐시에 남기지 않는다
  router.use((_req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    next();
  });

  // ── 추천 분류 ───────────────────────────────────────────────────
  router.get('/categories', handle('분류', async (req, res) => {
    res.json({ success: true, data: await service.listCategories(uid(req)) });
  }));
  router.post('/categories', handle('분류', async (req, res) => {
    const body = parseBody(categorySchema, req, res);
    if (!body) return;
    res.status(201).json({ success: true, data: await service.createCategory(uid(req), body) });
  }));
  router.put('/categories/:id', handle('분류', async (req, res) => {
    const id = idOf(req);
    const body = parseBody(updateCategorySchema, req, res);
    if (!body) return;
    const c = id ? await service.updateCategory(uid(req), id, body) : null;
    if (!c) return notFound(res);
    res.json({ success: true, data: c });
  }));
  router.delete('/categories/:id', handle('분류', async (req, res) => {
    const id = idOf(req);
    if (!id || !(await service.deleteCategory(uid(req), id))) return notFound(res);
    res.json({ success: true });
  }));

  // ── 작품 ────────────────────────────────────────────────────────
  router.get('/works', handle('목록', async (req, res) => {
    const q = listQuerySchema.safeParse(req.query);
    if (!q.success) {
      res.status(400).json({ success: false, code: 'INVALID_INPUT', error: '검색 조건이 올바르지 않습니다.' });
      return;
    }
    res.json({ success: true, data: await service.listWorks(uid(req), q.data) });
  }));
  router.post('/works', handle('작품', async (req, res) => {
    const body = parseBody(createWorkSchema, req, res);
    if (!body) return;
    res.status(201).json({ success: true, data: await service.createWork(uid(req), body) });
  }));
  router.get('/works/:id', handle('작품', async (req, res) => {
    const id = idOf(req);
    const w = id ? await service.getWork(uid(req), id) : null;
    if (!w) return notFound(res, '작품을 찾을 수 없습니다.');
    res.json({ success: true, data: w });
  }));
  router.put('/works/:id', handle('작품', async (req, res) => {
    const id = idOf(req);
    const body = parseBody(updateWorkSchema, req, res);
    if (!body) return;
    const w = id ? await service.updateWork(uid(req), id, body) : null;
    if (!w) return notFound(res, '작품을 찾을 수 없습니다.');
    res.json({ success: true, data: w });
  }));
  router.delete('/works/:id', handle('작품', async (req, res) => {
    const id = idOf(req);
    if (!id || !(await service.deleteWork(uid(req), id))) return notFound(res, '작품을 찾을 수 없습니다.');
    res.json({ success: true });
  }));

  // ── 포스터 ──────────────────────────────────────────────────────
  const rawImage = express.raw({ type: () => true, limit: POSTER_MAX_BYTES + 1024 });
  router.post('/works/:id/poster', rawImage, handle('포스터를 저장하지 못했습니다', async (req, res) => {
    const id = idOf(req);
    const buf = req.body as unknown;
    if (!Buffer.isBuffer(buf) || buf.length === 0) {
      res.status(400).json({ success: false, code: 'NO_FILE', error: '그림 파일이 없습니다.' });
      return;
    }
    const name = decodeURIComponent(String(req.headers['x-filename'] ?? 'poster'));
    const w = id ? await service.setPoster(uid(req), id, buf, name) : null;
    if (!w) return notFound(res, '작품을 찾을 수 없습니다.');
    res.json({ success: true, data: w });
  }));
  router.get('/works/:id/poster', handle('포스터를 열지 못했습니다', async (req, res) => {
    const id = idOf(req);
    const p = id ? await service.getPoster(uid(req), id) : null;
    if (!p) return notFound(res, '포스터가 없습니다.');
    res.set('X-Content-Type-Options', 'nosniff');
    res.type(p.mime).send(p.data);
  }));
  router.delete('/works/:id/poster', handle('포스터를 지우지 못했습니다', async (req, res) => {
    const id = idOf(req);
    if (!id || !(await service.deletePoster(uid(req), id))) return notFound(res, '작품을 찾을 수 없습니다.');
    res.json({ success: true });
  }));

  // ── 항목 (시즌·파트·OVA·OAD·극장판) ─────────────────────────────────
  router.post('/works/:id/entries', handle('항목', async (req, res) => {
    const id = idOf(req);
    const body = parseBody(createEntrySchema, req, res);
    if (!body) return;
    const e = id ? await service.addEntry(uid(req), id, body) : null;
    if (!e) return notFound(res, '작품을 찾을 수 없습니다.');
    res.status(201).json({ success: true, data: e });
  }));
  router.put('/entries/:id', handle('항목', async (req, res) => {
    const id = idOf(req);
    const body = parseBody(updateEntrySchema, req, res);
    if (!body) return;
    const e = id ? await service.updateEntry(uid(req), id, body) : null;
    if (!e) return notFound(res, '항목을 찾을 수 없습니다.');
    res.json({ success: true, data: e });
  }));
  router.delete('/entries/:id', handle('항목', async (req, res) => {
    const id = idOf(req);
    if (!id || !(await service.deleteEntry(uid(req), id))) return notFound(res, '항목을 찾을 수 없습니다.');
    res.json({ success: true });
  }));

  // ── 빠른 기록 ────────────────────────────────────────────────────
  router.post('/entries/:id/next', handle('기록', async (req, res) => {
    const id = idOf(req);
    const body = parseBody(nextEpisodeSchema, req, res);
    if (!body) return;
    if (!id) return notFound(res, '항목을 찾을 수 없습니다.');
    res.json({ success: true, data: await service.nextEpisode(uid(req), id, body.date) });
  }));
  router.post('/entries/:id/status', handle('기록', async (req, res) => {
    const id = idOf(req);
    const body = parseBody(setStatusSchema, req, res);
    if (!body) return;
    if (!id) return notFound(res, '항목을 찾을 수 없습니다.');
    res.json({ success: true, data: await service.setStatus(uid(req), id, body.status, body.date) });
  }));
  router.post('/entries/:id/rewatch', handle('기록', async (req, res) => {
    const id = idOf(req);
    const body = parseBody(nextEpisodeSchema, req, res);
    if (!body) return;
    if (!id) return notFound(res, '항목을 찾을 수 없습니다.');
    res.json({ success: true, data: await service.startRewatch(uid(req), id, body.date) });
  }));
  router.post('/entries/:id/undo', handle('되돌리기', async (req, res) => {
    const id = idOf(req);
    if (!id) return notFound(res, '항목을 찾을 수 없습니다.');
    res.json({ success: true, data: await service.undo(uid(req), id) });
  }));

  // ── 회차 (재시청 기록) ───────────────────────────────────────────
  router.post('/entries/:id/runs', handle('회차', async (req, res) => {
    const id = idOf(req);
    const body = parseBody(createRunSchema, req, res);
    if (!body) return;
    const e = id ? await service.addRun(uid(req), id, body) : null;
    if (!e) return notFound(res, '항목을 찾을 수 없습니다.');
    res.status(201).json({ success: true, data: e });
  }));
  router.put('/runs/:id', handle('회차', async (req, res) => {
    const id = idOf(req);
    const body = parseBody(updateRunSchema, req, res);
    if (!body) return;
    const e = id ? await service.updateRun(uid(req), id, body) : null;
    if (!e) return notFound(res, '회차를 찾을 수 없습니다.');
    res.json({ success: true, data: e });
  }));
  router.delete('/runs/:id', handle('회차', async (req, res) => {
    const id = idOf(req);
    const e = id ? await service.deleteRun(uid(req), id) : null;
    if (!e) return notFound(res, '회차를 찾을 수 없습니다.');
    res.json({ success: true, data: e });
  }));

  // ── 후기 ────────────────────────────────────────────────────────
  router.post('/works/:id/reviews', handle('후기', async (req, res) => {
    const id = idOf(req);
    const body = parseBody(reviewSchema, req, res);
    if (!body) return;
    const r = id ? await service.addReview(uid(req), id, body) : null;
    if (!r) return notFound(res, '작품을 찾을 수 없습니다.');
    res.status(201).json({ success: true, data: r });
  }));
  router.put('/reviews/:id', handle('후기', async (req, res) => {
    const id = idOf(req);
    const body = parseBody(reviewSchema, req, res);
    if (!body) return;
    const r = id ? await service.updateReview(uid(req), id, body) : null;
    if (!r) return notFound(res, '후기를 찾을 수 없습니다.');
    res.json({ success: true, data: r });
  }));
  router.delete('/reviews/:id', handle('후기', async (req, res) => {
    const id = idOf(req);
    if (!id || !(await service.deleteChild(uid(req), 'media_reviews', id))) return notFound(res, '후기를 찾을 수 없습니다.');
    res.json({ success: true });
  }));

  // ── 소장 ────────────────────────────────────────────────────────
  router.post('/works/:id/owned', handle('소장', async (req, res) => {
    const id = idOf(req);
    const body = parseBody(createOwnedSchema, req, res);
    if (!body) return;
    const o = id ? await service.addOwned(uid(req), id, body) : null;
    if (!o) return notFound(res, '작품을 찾을 수 없습니다.');
    res.status(201).json({ success: true, data: o });
  }));
  router.put('/owned/:id', handle('소장', async (req, res) => {
    const id = idOf(req);
    const body = parseBody(updateOwnedSchema, req, res);
    if (!body) return;
    const o = id ? await service.updateOwned(uid(req), id, body) : null;
    if (!o) return notFound(res, '소장 기록을 찾을 수 없습니다.');
    res.json({ success: true, data: o });
  }));
  router.delete('/owned/:id', handle('소장', async (req, res) => {
    const id = idOf(req);
    if (!id || !(await service.deleteChild(uid(req), 'media_owned', id))) return notFound(res, '소장 기록을 찾을 수 없습니다.');
    res.json({ success: true });
  }));

  // ── 링크 ────────────────────────────────────────────────────────
  router.post('/works/:id/links', handle('링크', async (req, res) => {
    const id = idOf(req);
    const body = parseBody(createLinkSchema, req, res);
    if (!body) return;
    const l = id ? await service.addLink(uid(req), id, body) : null;
    if (!l) return notFound(res, '작품을 찾을 수 없습니다.');
    res.status(201).json({ success: true, data: l });
  }));
  router.put('/links/:id', handle('링크', async (req, res) => {
    const id = idOf(req);
    const body = parseBody(updateLinkSchema, req, res);
    if (!body) return;
    const l = id ? await service.updateLink(uid(req), id, body) : null;
    if (!l) return notFound(res, '링크를 찾을 수 없습니다.');
    res.json({ success: true, data: l });
  }));
  router.delete('/links/:id', handle('링크', async (req, res) => {
    const id = idOf(req);
    if (!id || !(await service.deleteChild(uid(req), 'media_links', id))) return notFound(res, '링크를 찾을 수 없습니다.');
    res.json({ success: true });
  }));

  return router;
}
