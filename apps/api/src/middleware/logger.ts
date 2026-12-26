import type { NextFunction, Request, Response } from 'express';

import { LOG_COLORS, formatLogLine, logEnabled } from '../logging/format';

// ── 스킵 경로 ────────────────────────────────────────────────
// health 체크는 매 30초마다 호출되어 로그를 오염시키므로 제외 (LOG_LEVEL=debug면 남김)

const SKIP_PATHS = new Set(['/health', '/health/']);
const NO_QUERY_PATHS = new Set(['/auth/oidc/callback']);

// ── 상태코드 → 색상 ───────────────────────────────────────────

function statusColor(status: number): string {
  if (status >= 500) return LOG_COLORS.red;
  if (status >= 400) return LOG_COLORS.yellow;
  if (status >= 300) return LOG_COLORS.cyan;
  return LOG_COLORS.green;
}

// ── HTTP 메서드 → 색상 ────────────────────────────────────────

function methodColor(method: string): string {
  switch (method.toUpperCase()) {
    case 'GET':
      return LOG_COLORS.blue;
    case 'POST':
      return LOG_COLORS.green;
    case 'PUT':
    case 'PATCH':
      return LOG_COLORS.yellow;
    case 'DELETE':
      return LOG_COLORS.red;
    default:
      return LOG_COLORS.gray;
  }
}

// ── HTTP 요청 로거 미들웨어 ────────────────────────────────────

export function requestLogger(req: Request, res: Response, next: NextFunction): void {
  if (!logEnabled(SKIP_PATHS.has(req.path) ? 'debug' : 'info')) {
    next();
    return;
  }

  const start = Date.now();
  const method = req.method.toUpperCase().padEnd(6);
  const path = req.path;
  // 싱글 사인온에서 돌아온 주소의 쿼리에는 일회용 인증 코드가 있다 — 남기지 않는다
  const query = !NO_QUERY_PATHS.has(path) && Object.keys(req.query).length > 0 ? `?${new URLSearchParams(req.query as Record<string, string>)}` : '';
  // 메서드/쿼리 문자열은 메시지 본문에서만 색상을 주고,
  // 공통 포맷(formatLogLine)의 timestamp/tag 포맷은 그대로 유지한다.
  const methodStyled = `${methodColor(req.method)}${method}${LOG_COLORS.reset}`;
  const queryStyled = query.length > 0 ? `${LOG_COLORS.dim}${query}${LOG_COLORS.reset}` : '';

  // 요청 수신 로그
  console.log(formatLogLine('http', `${LOG_COLORS.dim}→${LOG_COLORS.reset} ${methodStyled} ${path}${queryStyled}`));

  // 응답 완료 후 로그
  res.on('finish', () => {
    const ms = Date.now() - start;
    const status = res.statusCode;
    const durationStr = ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(2)}s`;

    const statusStyled = `${statusColor(status)}${status}${LOG_COLORS.reset}`;
    console.log(
      formatLogLine(
        'http',
        `${LOG_COLORS.dim}←${LOG_COLORS.reset} ${statusStyled} ${methodStyled} ${path} ${LOG_COLORS.dim}(${durationStr})${LOG_COLORS.reset}`,
      ),
    );
  });

  next();
}

// ── 구조화 로그 헬퍼 ─────────────────────────────────────────
// 라우트에서 이벤트성 로그를 찍을 때 사용.
// 오류 메시지·스택에 DB 연결 문자열이 섞여 와도(모듈·드라이버 오류 등) 비밀번호는 가려서 남긴다.

/** scheme://user:password@host → scheme://user:***@host */
export function redactUrlPasswords(text: string): string {
  return text.replace(/\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@'"]*):([^\s@/'"]+)@/gi, '$1:***@');
}

function line(msg: string, meta?: Record<string, unknown>): string {
  return redactUrlPasswords(`${msg}${meta ? ` ${JSON.stringify(meta)}` : ''}`);
}

export const log = {
  info(tag: string, msg: string, meta?: Record<string, unknown>): void {
    if (logEnabled('info')) console.log(formatLogLine(tag, line(msg, meta), 'info'));
  },

  warn(tag: string, msg: string, meta?: Record<string, unknown>): void {
    if (logEnabled('warn')) console.warn(formatLogLine(tag, line(msg, meta), 'warn'));
  },

  error(tag: string, msg: string, err?: unknown): void {
    const errStr = err == null
      ? ''
      : err instanceof Error
        ? ` — ${err.stack ?? err.message}`
        : ` — ${String(err)}`;
    console.error(formatLogLine(tag, redactUrlPasswords(`${msg}${errStr}`), 'error'));
  },

  success(tag: string, msg: string, meta?: Record<string, unknown>): void {
    if (logEnabled('success')) console.log(formatLogLine(tag, line(msg, meta), 'success'));
  },
};
