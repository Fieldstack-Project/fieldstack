import express, { Router, type Request, type Response } from 'express';

import type { BookService } from './books.js';
import { IMAGE_MAX_BYTES } from './file-store.js';
import { handle, idOf, makeAuth, notFound, parseBody, uid, type JwtManager } from './http.js';
import { createImportRouter } from './import/routes.js';
import type { ImportService } from './import/service.js';
import { createInfoRouter } from './info/routes.js';
import type { InfoService } from './info/service.js';
import type { MediaService } from './service.js';
import {
  categorySchema,
  createBookSchema,
  addEntrySchema,
  createLinkSchema,
  createOwnedSchema,
  createRunSchema,
  createWorkSchema,
  listBooksQuerySchema,
  listQuerySchema,
  nextEpisodeSchema,
  reviewSchema,
  setStatusSchema,
  updateBookSchema,
  updateCategorySchema,
  updateEntrySchema,
  updateLinkSchema,
  updateOwnedSchema,
  updateRunSchema,
  updateWorkSchema,
} from './validation.js';

export function createMediaRouter(service: MediaService, books: BookService, importer: ImportService, info: InfoService, jwtManager: JwtManager): Router {
  const router = Router();
  router.use(makeAuth(jwtManager));
  // 개인 기록 — 브라우저·서비스 워커 공용 캐시에 남기지 않는다
  router.use((_req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    next();
  });

  // ── 가져오기 (./import) ──────────────────────────────────────────
  router.use('/import', createImportRouter(importer));

  // ── 작품 정보 찾기·연결 (./info) ──────────────────────────────────
  router.use(createInfoRouter(info));

  // ── 추천 분류 ───────────────────────────────────────────────────
  router.get('/categories', handle('카테고리', async (req, res) => {
    res.json({ success: true, data: await service.listCategories(uid(req)) });
  }));
  router.post('/categories', handle('카테고리', async (req, res) => {
    const body = parseBody(categorySchema, req, res);
    if (!body) return;
    res.status(201).json({ success: true, data: await service.createCategory(uid(req), body) });
  }));
  router.put('/categories/:id', handle('카테고리', async (req, res) => {
    const id = idOf(req);
    const body = parseBody(updateCategorySchema, req, res);
    if (!body) return;
    const c = id ? await service.updateCategory(uid(req), id, body) : null;
    if (!c) return notFound(res);
    res.json({ success: true, data: c });
  }));
  router.delete('/categories/:id', handle('카테고리', async (req, res) => {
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
    res.json({ success: true, data: await service.listWorks(uid(req), { ...q.data, matchInfo: true }) });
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
  const rawImage = express.raw({ type: () => true, limit: IMAGE_MAX_BYTES + 1024 });
  /** 올린 그림과 파일 이름 (없으면 400) */
  const uploaded = (req: Request, res: Response): { data: Buffer; name: string } | null => {
    const data = req.body as unknown;
    if (Buffer.isBuffer(data) && data.length > 0) return { data, name: decodeURIComponent(String(req.headers['x-filename'] ?? 'poster')) };
    res.status(400).json({ success: false, code: 'NO_FILE', error: '그림 파일이 없습니다.' });
    return null;
  };
  const sendImage = (res: Response, image: { data: Buffer; mime: string }): void => {
    res.set('X-Content-Type-Options', 'nosniff');
    res.type(image.mime).send(image.data);
  };
  router.post('/works/:id/poster', rawImage, handle('포스터를 저장하지 못했습니다', async (req, res) => {
    const id = idOf(req);
    const file = uploaded(req, res);
    if (!file) return;
    const w = id ? await service.setPoster(uid(req), id, file.data, file.name) : null;
    if (!w) return notFound(res, '작품을 찾을 수 없습니다.');
    res.json({ success: true, data: w });
  }));
  router.get('/works/:id/poster', handle('포스터를 열지 못했습니다', async (req, res) => {
    const id = idOf(req);
    const p = id ? await service.getPoster(uid(req), id) : null;
    if (!p) return notFound(res, '포스터가 없습니다.');
    sendImage(res, p);
  }));
  router.delete('/works/:id/poster', handle('포스터를 지우지 못했습니다', async (req, res) => {
    const id = idOf(req);
    if (!id || !(await service.deletePoster(uid(req), id))) return notFound(res, '작품을 찾을 수 없습니다.');
    res.json({ success: true });
  }));

  // ── 항목 (시즌·파트·OVA·OAD·극장판) ─────────────────────────────────
  router.post('/works/:id/entries', handle('항목', async (req, res) => {
    const id = idOf(req);
    const body = parseBody(addEntrySchema, req, res);
    if (!body) return;
    const { seriesItemId, ...input } = body;
    const keys = id && seriesItemId ? await info.series.keysOf(uid(req), id, seriesItemId) : null;
    if (seriesItemId && !keys) return notFound(res, '시리즈 구성에서 작품을 찾을 수 없습니다. 새로 고친 뒤 다시 해 주세요.');
    const e = id ? await service.addEntry(uid(req), id, input, keys) : null;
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
    res.json({ success: true, data: await service.setStatus(uid(req), id, body.status, body.date, body.startEpisode) });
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

  // ── 도서 (원작·관련 도서, 애니 없이 따로 적은 것도) ─────────────────
  router.get('/books', handle('도서', async (req, res) => {
    const q = listBooksQuerySchema.safeParse(req.query);
    if (!q.success) {
      res.status(400).json({ success: false, code: 'INVALID_INPUT', error: '검색 조건이 올바르지 않습니다.' });
      return;
    }
    res.json({ success: true, data: await books.list(uid(req), q.data.q, q.data.sort) });
  }));
  router.post('/books', handle('도서', async (req, res) => {
    const body = parseBody(createBookSchema, req, res);
    if (!body) return;
    res.status(201).json({ success: true, data: await books.create(uid(req), body) });
  }));
  router.put('/books/:id', handle('도서', async (req, res) => {
    const id = idOf(req);
    const body = parseBody(updateBookSchema, req, res);
    if (!body) return;
    const b = id ? await books.update(uid(req), id, body) : null;
    if (!b) return notFound(res, '도서를 찾을 수 없습니다.');
    res.json({ success: true, data: b });
  }));
  router.delete('/books/:id', handle('도서', async (req, res) => {
    const id = idOf(req);
    if (!id || !(await books.remove(uid(req), id))) return notFound(res, '도서를 찾을 수 없습니다.');
    res.json({ success: true });
  }));

  router.post('/books/:id/cover', rawImage, handle('표지를 저장하지 못했습니다', async (req, res) => {
    const id = idOf(req);
    const file = uploaded(req, res);
    if (!file) return;
    const b = id ? await books.setCover(uid(req), id, file.data, file.name) : null;
    if (!b) return notFound(res, '도서를 찾을 수 없습니다.');
    res.json({ success: true, data: b });
  }));
  router.get('/books/:id/cover', handle('표지를 열지 못했습니다', async (req, res) => {
    const id = idOf(req);
    const c = id ? await books.getCover(uid(req), id) : null;
    if (!c) return notFound(res, '표지가 없습니다.');
    sendImage(res, c);
  }));
  router.delete('/books/:id/cover', handle('표지를 지우지 못했습니다', async (req, res) => {
    const id = idOf(req);
    const b = id ? await books.deleteCover(uid(req), id) : null;
    if (!b) return notFound(res, '도서를 찾을 수 없습니다.');
    res.json({ success: true, data: b });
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
