import express, { Router } from 'express';
import type { NextFunction, Request, Response } from 'express';
import { z } from 'zod';

import { IMPORT_MAX_BYTES } from '../../types/import.js';
import { handle, idOf, notFound, parseBody, uid } from '../http.js';
import type { ImportService } from './service.js';

const applySchema = z.object({
  importId: z.uuid(),
  keys: z.array(z.string().max(20)).min(1).max(20_000),
  /** 도서를 붙일 곳 — 'none' | 'work:<ID>' | 'record:<key>' (없으면 미리보기의 짐작대로) */
  bookTargets: z.record(z.string().max(20), z.string().regex(/^(none|work:[0-9a-f-]{36}|record:\d{1,6})$/i)).optional(),
});

/** 올린 파일 이름 (경로를 떼고 200자까지) */
function fileNameOf(req: Request): string {
  const header = String(req.headers['x-filename'] ?? '');
  let name = header;
  try {
    name = decodeURIComponent(header);
  } catch {
    /* 인코딩이 틀리면 받은 그대로 */
  }
  return name.split(/[\\/]/).pop()!.trim().slice(0, 200) || 'export.zip';
}

/** 노션 가져오기 — 미디어 라우터의 /import 아래 (로그인 확인은 바깥 라우터에서) */
export function createImportRouter(service: ImportService): Router {
  const router = Router();

  const rawZip = express.raw({ type: () => true, limit: IMPORT_MAX_BYTES });
  const tooLarge = (res: Response): void => {
    res.status(413).json({ success: false, code: 'FILE_TOO_LARGE', error: '파일이 너무 큽니다 (100MB까지).' });
  };
  const readZipBody = (req: Request, res: Response, next: NextFunction): void => {
    // express.raw 는 본문을 끝까지 받은 뒤에 거절하므로, 알린 크기가 크면 받기 전에 거절한다
    if (Number(req.headers['content-length'] ?? 0) > IMPORT_MAX_BYTES) return tooLarge(res);
    rawZip(req, res, (err?: unknown) => {
      if (!err) return next();
      if ((err as { type?: string }).type === 'entity.too.large') return tooLarge(res);
      res.status(400).json({ success: false, code: 'NO_FILE', error: '파일을 받지 못했습니다.' });
    });
  };

  router.post('/notion/preview', readZipBody, handle('가져오기', async (req, res) => {
    const buf = req.body as unknown;
    if (!Buffer.isBuffer(buf) || buf.length === 0) {
      res.status(400).json({ success: false, code: 'NO_FILE', error: '파일이 없습니다.' });
      return;
    }
    res.json({ success: true, data: await service.preview(uid(req), buf, fileNameOf(req)) });
  }));
  router.post('/notion/apply', handle('가져오기', async (req, res) => {
    const body = parseBody(applySchema, req, res);
    if (!body) return;
    res.json({ success: true, data: await service.apply(uid(req), body.importId, body.keys, body.bookTargets) });
  }));

  router.get('/history', handle('가져오기 이력', async (req, res) => {
    res.json({ success: true, data: await service.history(uid(req)) });
  }));
  router.get('/history/:id', handle('가져오기 이력', async (req, res) => {
    const id = idOf(req);
    const items = id ? await service.historyItems(uid(req), id) : null;
    if (!items) return notFound(res);
    res.json({ success: true, data: items });
  }));

  return router;
}
