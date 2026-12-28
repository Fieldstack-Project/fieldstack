import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { z } from 'zod';

import { MediaError } from './errors.js';
import { isStorageUnavailable } from './file-store.js';
import { isIntegrationBlocked } from './info/service.js';
import { ID_PATTERN } from './validation.js';

// ── 라우터 공통: 로그인 확인 · 입력 확인 · 오류 응답 ─────────────────────

export type JwtManager = {
  verifyAccessToken(token: string): Promise<{ userId: string; email: string }>;
};

type AuthRequest = Request & { userId: string };

export function makeAuth(jwtManager: JwtManager): RequestHandler {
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

export function uid(req: Request): string {
  return (req as AuthRequest).userId;
}

/** 경로의 ID (UUID 가 아니면 null → 404, PostgreSQL UUID 형 오류로 500 이 나지 않게) */
export function idOf(req: Request, name = 'id'): string | null {
  const v = (req.params as Record<string, string | string[] | undefined>)[name];
  const s = Array.isArray(v) ? v[0] : v;
  return s && ID_PATTERN.test(s) ? s.toLowerCase() : null;
}

export function notFound(res: Response, what = '찾을 수 없습니다.'): void {
  res.status(404).json({ success: false, code: 'NOT_FOUND', error: what });
}

export function parseBody<S extends z.ZodType>(schema: S, req: Request, res: Response): z.infer<S> | null {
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
  if (isIntegrationBlocked(err)) {
    res.status(503).json({ success: false, code: err.code, error: err.message });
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
export function handle(what: string, fn: (req: Request, res: Response) => Promise<void>): RequestHandler {
  return (req, res) => {
    fn(req, res).catch((err: unknown) => sendError(res, err, what));
  };
}
