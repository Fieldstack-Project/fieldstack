import type { ErrorRequestHandler } from 'express';
import { formatLogLine } from '../logging/format';

/** 요청이 잘못된 것 (너무 큰 본문·깨진 JSON 등) — express 와 body-parser 가 4xx 상태를 붙여 던진다 */
function badRequestStatus(err: unknown): number | null {
  const status = (err as { status?: unknown } | null)?.status;
  return typeof status === 'number' && status >= 400 && status < 500 ? status : null;
}

export const errorHandler: ErrorRequestHandler = (err, _req, res, next) => {
  if (res.headersSent) {
    next(err);
    return;
  }

  const bad = badRequestStatus(err);
  if (bad !== null) {
    res.status(bad).json({
      success: false,
      code: bad === 413 ? 'PAYLOAD_TOO_LARGE' : 'BAD_REQUEST',
      error: bad === 413 ? '보낸 내용이 너무 큽니다.' : '요청을 읽지 못했습니다.',
    });
    return;
  }

  const isDev = process.env['NODE_ENV'] === 'development';
  const detail = err instanceof Error ? err.stack ?? err.message : String(err);
  console.error(formatLogLine('api', `unhandled error: ${detail}`, 'error'));

  res.status(500).json({
    success: false,
    error: 'Internal server error',
    ...(isDev && { message: (err as Error).message }),
  });
};
