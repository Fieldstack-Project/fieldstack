import crypto from 'node:crypto';

import jwt from 'jsonwebtoken';

import type { DbProvider } from '../../db/index.js';
import type { JwtSessionManager, JwtSessionPayload, SessionToken } from '../index.js';

// 액세스 토큰(15분): 짧게 유지해 탈취 피해 최소화. 리프레시로 자동 갱신.
// 리프레시 토큰: 로그인이 이어지는 시간. rotateRefreshToken() 호출 시 같은 세션 줄의 해시를 새것으로 바꾸고(토큰 회전)
// 그때부터 다시 센다 — 그래서 "마지막으로 쓴 때부터"의 시간이다. "로그인 상태 유지"를 켠 세션은 더 길다.
const ACCESS_TTL_SECS = 15 * 60; // 15분

export interface SessionDurations {
  /** 보통 로그인 (초) */
  normal: number;
  /** "로그인 상태 유지"를 켠 로그인 (초) */
  remember: number;
}

export const DEFAULT_SESSION_DURATIONS: SessionDurations = { normal: 24 * 3600, remember: 30 * 24 * 3600 };

export interface IssueOptions {
  /** 로그인 화면의 "로그인 상태 유지" */
  remember?: boolean;
}

function sha256(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

/**
 * 세션 = `sessions` 표의 한 줄 (기기 하나의 로그인).
 *
 * - access 토큰에는 세션 id가 들어 있고, 확인할 때마다 그 세션 줄이 아직 있는지 본다.
 *   그래서 로그아웃·"다른 기기에서 로그아웃"·사용자 삭제로 세션 줄이 지워지면 이미 준 access 토큰도
 *   만료(15분)를 기다리지 않고 바로 막힌다.
 * - 리프레시로 토큰을 바꿔도 세션 id는 그대로다 (같은 기기). 예전 리프레시 토큰은 해시가 바뀌어 다시 쓸 수 없다.
 * - access 확인·리프레시 모두 사용자의 `is_active`도 본다. 관리자가 비활성으로 바꾸면 세션을 지우지만,
 *   지우는 사이에 들어온 요청이나 지우지 못한 경우에도 비활성 계정은 통하지 않는다.
 */
export class JwtSessionManagerImpl implements JwtSessionManager {
  public constructor(
    private readonly db: DbProvider,
    private readonly accessSecret: string,
    private readonly refreshSecret: string,
    private readonly durations: SessionDurations = DEFAULT_SESSION_DURATIONS,
  ) {}

  private ttl(remember: boolean): number {
    return remember ? this.durations.remember : this.durations.normal;
  }

  private expiresAt(remember: boolean): string {
    return new Date(Date.now() + this.ttl(remember) * 1000).toISOString();
  }

  private signAccess(payload: JwtSessionPayload, remember: boolean): string {
    return jwt.sign(
      { userId: payload.userId, sessionId: payload.sessionId },
      this.accessSecret,
      { expiresIn: Math.min(ACCESS_TTL_SECS, this.ttl(remember)) },
    );
  }

  public async issueTokens(payload: JwtSessionPayload, opts: IssueOptions = {}): Promise<SessionToken> {
    const remember = opts.remember === true;
    // 48바이트 = 384비트 난수 → base64url 인코딩 후 64자 문자열.
    // DB에는 SHA-256 해시만 저장해 원본 토큰 노출 위험을 줄인다.
    const refreshToken = crypto.randomBytes(48).toString('base64url');

    // sessions 테이블에 저장 (sessionId가 PK)
    await this.db.query(
      'INSERT INTO sessions (id, user_id, refresh_token_hash, expires_at, remember) VALUES ($1, $2, $3, $4, $5)',
      [payload.sessionId, payload.userId, sha256(refreshToken), this.expiresAt(remember), remember],
    );

    return { accessToken: this.signAccess(payload, remember), refreshToken };
  }

  /**
   * 서명·만료를 확인하고, 그 세션이 아직 살아 있는지(끊기지 않았는지) DB에서 확인한다.
   * DB에 물어볼 수 없을 때(장애)는 서명·만료만으로 통과시킨다 — 그때는 뒤 처리도 DB가 없어 실패하므로
   * 끊긴 세션이 얻는 것이 거의 없고, 401을 주면 화면이 모든 사용자를 로그아웃시키기 때문이다.
   */
  public async verifyAccessToken(token: string): Promise<JwtSessionPayload> {
    const decoded = jwt.verify(token, this.accessSecret) as JwtSessionPayload;
    type Row = { id: string; is_active: boolean };
    let rows: Row[];
    try {
      rows = await this.db.query<Row>(
        'SELECT s.id, u.is_active FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = $1 AND s.user_id = $2',
        [decoded.sessionId, decoded.userId],
      );
    } catch {
      return { userId: decoded.userId, sessionId: decoded.sessionId };
    }
    if (rows.length === 0) throw new Error('Session revoked');
    if (!rows[0]!.is_active) throw new Error('Account is disabled');
    return { userId: decoded.userId, sessionId: decoded.sessionId };
  }

  public async rotateRefreshToken(refreshToken: string): Promise<SessionToken> {
    const oldHash = sha256(refreshToken);

    type Row = { id: string; user_id: string; expires_at: string; remember: boolean; is_active: boolean };
    const [session] = await this.db.query<Row>(
      'SELECT s.id, s.user_id, s.expires_at, s.remember, u.is_active FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.refresh_token_hash = $1',
      [oldHash],
    );
    if (!session) throw new Error('Invalid refresh token');
    if (new Date(session.expires_at) < new Date()) throw new Error('Refresh token expired');
    if (!session.is_active) {
      // 비활성 계정의 남은 세션은 다시 쓸 수 없게 지운다
      await this.db.query('DELETE FROM sessions WHERE id = $1', [session.id]);
      throw new Error('Account is disabled');
    }
    const payload = { userId: session.user_id, sessionId: session.id };
    const tokens = await this.replaceTokens(payload, Boolean(session.remember), oldHash);
    if (!tokens) throw new Error('Invalid refresh token');
    return tokens;
  }

  /** 같은 세션 줄의 해시만 바꾼다. 예전 해시일 때만 바꾸므로 같은 리프레시 토큰을 동시에 두 번 써도 한 번만 통한다. */
  private async replaceTokens(
    payload: JwtSessionPayload,
    remember: boolean,
    oldHash: string,
  ): Promise<SessionToken | null> {
    const refreshToken = crypto.randomBytes(48).toString('base64url');
    const nextHash = sha256(refreshToken);
    await this.db.query(
      'UPDATE sessions SET refresh_token_hash = $1, expires_at = $2 WHERE id = $3 AND refresh_token_hash = $4',
      [nextHash, this.expiresAt(remember), payload.sessionId, oldHash],
    );
    const [updated] = await this.db.query<{ id: string }>(
      'SELECT id FROM sessions WHERE id = $1 AND refresh_token_hash = $2',
      [payload.sessionId, nextHash],
    );
    return updated ? { accessToken: this.signAccess(payload, remember), refreshToken } : null;
  }

  private async liveSession(payload: JwtSessionPayload): Promise<{ hash: string; remember: boolean } | null> {
    type Row = { refresh_token_hash: string; expires_at: string; remember: boolean; is_active: boolean };
    const [row] = await this.db.query<Row>(
      'SELECT s.refresh_token_hash, s.expires_at, s.remember, u.is_active FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = $1 AND s.user_id = $2',
      [payload.sessionId, payload.userId],
    );
    if (!row?.is_active || new Date(row.expires_at) < new Date()) return null;
    return { hash: row.refresh_token_hash, remember: Boolean(row.remember) };
  }

  /** 세션이 아직 살아 있는지: 로그아웃·끊김·기간 지남·꺼진 계정이면 false */
  public async isSessionAlive(payload: JwtSessionPayload): Promise<boolean> {
    return (await this.liveSession(payload)) !== null;
  }

  /**
   * 토큰 없이, 살아 있는 세션에 새 토큰을 준다 (새 세션은 만들지 않음 — 예전 리프레시 토큰은 못 쓰게 된다).
   * 이 브라우저가 그 세션의 것이라는 확인은 부르는 쪽이 먼저 해야 한다. 지금은 싱글 사인온 연결·본인 확인에서
   * 돌아왔을 때만 쓴다 (apps/api routes/oidc.ts). 세션이 살아 있지 않으면 null.
   */
  public async reissueTokens(payload: JwtSessionPayload): Promise<{ tokens: SessionToken; remember: boolean } | null> {
    // 다른 탭이 그 사이에 리프레시했으면 해시가 바뀌어 있다 → 한 번 더
    for (let i = 0; i < 2; i++) {
      const session = await this.liveSession(payload);
      if (!session) return null;
      const tokens = await this.replaceTokens(payload, session.remember, session.hash);
      if (tokens) return { tokens, remember: session.remember };
    }
    return null;
  }

  public async revokeSession(sessionId: string): Promise<void> {
    await this.db.query('DELETE FROM sessions WHERE id = $1', [sessionId]);
  }

  /**
   * 한 사용자의 세션을 모두 끊는다. `exceptSessionId`를 주면 그 세션(지금 쓰는 기기)만 남긴다.
   * 끊은 세션 수를 돌려준다.
   */
  public async revokeUserSessions(userId: string, exceptSessionId?: string): Promise<number> {
    // id 열이 PostgreSQL에서는 UUID라 빈 문자열과 비교할 수 없다 → 남길 세션이 없으면 조건을 빼고 묻는다
    const where = exceptSessionId ? 'user_id = $1 AND id <> $2' : 'user_id = $1';
    const params = exceptSessionId ? [userId, exceptSessionId] : [userId];
    type CountRow = { n: string | number };
    const [row] = await this.db.query<CountRow>(`SELECT COUNT(*) AS n FROM sessions WHERE ${where}`, params);
    await this.db.query(`DELETE FROM sessions WHERE ${where}`, params);
    return Number(row?.n ?? 0);
  }
}
