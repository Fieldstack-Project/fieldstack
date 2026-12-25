import crypto from 'node:crypto';

import type { NextFunction, Request, RequestHandler, Response } from 'express';

import { checkAdminPin, PinInputSchema, type AdminPinDeps } from './admin-pin';

// ── 관리자 PIN 확인 증표 (5부 F5 ④, 결정 #2 바뀜 줄) ─────────────────
//
// 관리자 화면에 들어갈 때는 PIN을 묻지 않고(관리자 계정인지만 — requireAdmin), 중요한 동작에만 PIN을 묻는다.
// PIN을 맞히면 서버가 짧게 사는 증표(무작위 문자열)를 주고, 5분 동안은 그 증표로 다시 묻지 않는다.
//
//   - 증표는 로그인한 사용자 + 그 로그인 세션(sessions.id)에 묶인다. 다른 세션·다른 사용자는 쓸 수 없다.
//   - 로그아웃하면 그 세션의 증표를 지운다. 세션이 끊기면(다른 기기 로그아웃·비활성·삭제) requireAdmin이
//     먼저 막으므로 남은 증표도 쓸 수 없다. PIN을 바꾸면 모든 증표를 지운다.
//   - 서버 메모리에만 둔다 (DB에 넣지 않음). 서버를 다시 켜면 다시 PIN을 묻는다 — 5분짜리라 이쪽이 단순하고 안전하다.
//   - 증표 자체는 저장하지 않고 SHA-256 해시로만 찾는다.
//
// 요청 쪽:
//   - 헤더 `X-Admin-Pin-Token: <증표>` 를 보내거나,
//   - 본문에 `pin`(예전 화면·F4의 `adminPin`도)을 넣으면 그 자리에서 PIN을 확인하고 증표를 새로 준다.
//   - 둘 다 없거나 증표가 지났으면 403 + `code: 'PIN_REQUIRED'` + 헤더 `X-Admin-Pin: required` → 화면이 PIN 창을 띄운다.
// 증표를 줄 때는 응답 헤더 `X-Admin-Pin-Token`·`X-Admin-Pin-Expires`(Unix ms)로 함께 보낸다.

export const PIN_GRANT_TTL_MS = 5 * 60_000;
export const PIN_TOKEN_HEADER = 'x-admin-pin-token';
export const PIN_EXPIRES_HEADER = 'x-admin-pin-expires';
/** 'required' (PIN 필요) | 'invalid' (넣은 PIN이 틀림) */
export const PIN_STATE_HEADER = 'x-admin-pin';
/** PIN을 정해 두었는지 ('true' | 'false') — false면 화면이 "새 PIN 정하기"를 띄운다 */
export const PIN_SET_HEADER = 'x-admin-pin-set';

export interface PinGrant {
  userId: string;
  sessionId: string;
  expiresAt: number;
}

function sha256(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

export class PinGrantStore {
  private readonly grants = new Map<string, PinGrant>();

  public constructor(
    private readonly now: () => number = Date.now,
    public readonly ttlMs: number = PIN_GRANT_TTL_MS,
  ) {}

  /** 새 증표를 준다. 같은 세션의 예전 증표는 지운다 (세션당 하나). */
  public issue(userId: string, sessionId: string): { token: string; expiresAt: number } {
    this.sweep();
    this.revokeSession(sessionId);
    const token = crypto.randomBytes(32).toString('base64url');
    const expiresAt = this.now() + this.ttlMs;
    this.grants.set(sha256(token), { userId, sessionId, expiresAt });
    return { token, expiresAt };
  }

  /** 증표가 이 사용자·세션의 것이고 아직 살아 있으면 그 증표 정보, 아니면 null */
  public check(token: string | undefined | null, userId: string, sessionId: string): PinGrant | null {
    if (!token) return null;
    const key = sha256(token);
    const grant = this.grants.get(key);
    if (!grant) return null;
    if (grant.expiresAt <= this.now()) {
      this.grants.delete(key);
      return null;
    }
    if (grant.userId !== userId || grant.sessionId !== sessionId) return null;
    return grant;
  }

  public revokeSession(sessionId: string): void {
    for (const [key, g] of this.grants) if (g.sessionId === sessionId) this.grants.delete(key);
  }

  public revokeUser(userId: string): void {
    for (const [key, g] of this.grants) if (g.userId === userId) this.grants.delete(key);
  }

  public revokeAll(): void {
    this.grants.clear();
  }

  /** 살아 있는 증표 수 (시험용) */
  public get size(): number {
    this.sweep();
    return this.grants.size;
  }

  private sweep(): void {
    const now = this.now();
    for (const [key, g] of this.grants) if (g.expiresAt <= now) this.grants.delete(key);
  }
}

export interface PinStepUpDeps extends AdminPinDeps {
  pinGrants: PinGrantStore;
}

/** 증표를 응답 헤더에 싣는다 (화면의 apiFetch가 받아 둔다) */
export function sendGrantHeaders(res: Response, grant: { token?: string; expiresAt: number }): void {
  if (grant.token) res.setHeader(PIN_TOKEN_HEADER, grant.token);
  res.setHeader(PIN_EXPIRES_HEADER, String(grant.expiresAt));
}

/** 본문의 PIN (pin, 예전 adminPin). 없으면 undefined */
function bodyPin(req: Request): unknown {
  const body = req.body as Record<string, unknown> | undefined;
  if (!body || typeof body !== 'object') return undefined;
  return body['pin'] ?? body['adminPin'];
}

/**
 * 중요한 동작 앞에서 PIN 확인을 요구한다 (requireAdmin 뒤에서 — req.auth가 있어야 함).
 * 통과하면 true. 아니면 응답(403 PIN_REQUIRED / 403 PIN_INVALID / 429 잠김 / 400 형식)을 보내고 false.
 */
export async function pinStepUp(deps: PinStepUpDeps, req: Request, res: Response): Promise<boolean> {
  const auth = req.auth;
  if (!auth) {
    res.status(401).json({ success: false, error: 'Unauthorized' });
    return false;
  }
  const existing = deps.pinGrants.check(req.get(PIN_TOKEN_HEADER), auth.userId, auth.sessionId);
  if (existing) {
    sendGrantHeaders(res, existing);
    return true;
  }

  const raw = bodyPin(req);
  if (raw !== undefined && raw !== null && raw !== '') {
    const parsed = PinInputSchema.safeParse(raw);
    if (!parsed.success) {
      res.status(400).json({ success: false, code: 'PIN_FORMAT', error: 'PIN은 숫자로 입력하세요.' });
      return false;
    }
    const ok = await checkAdminPin(deps, req, res, parsed.data, {
      status: 403,
      error: 'PIN이 올바르지 않습니다.',
      code: 'PIN_INVALID',
    });
    if (!ok) return false;
    sendGrantHeaders(res, deps.pinGrants.issue(auth.userId, auth.sessionId));
    return true;
  }

  const pinSet = await deps.adminPin.hasPin().catch(() => true);
  res.setHeader(PIN_STATE_HEADER, 'required');
  res.setHeader(PIN_SET_HEADER, pinSet ? 'true' : 'false');
  res.status(403).json({
    success: false,
    code: 'PIN_REQUIRED',
    pinSet,
    error: pinSet
      ? '이 작업은 관리자 PIN 확인이 필요합니다.'
      : '관리자 PIN이 아직 없습니다. 먼저 새 PIN을 정하세요.',
  });
  return false;
}

/** 라우트에 끼우는 형태: `router.post('/x', adminGuard, requirePinStepUp(services), handler)` */
export function requirePinStepUp(deps: PinStepUpDeps): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    pinStepUp(deps, req, res)
      .then((ok) => {
        if (ok) next();
      })
      .catch((err: unknown) => {
        res.status(500).json({ success: false, error: (err as Error).message });
      });
  };
}
