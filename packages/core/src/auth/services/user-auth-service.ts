import crypto from 'node:crypto';

import type { DbProvider } from '../../db/index.js';
import type { SessionToken } from '../index.js';
import type { JwtSessionManagerImpl } from './jwt-manager.js';
import { hashPassword, verifyPassword } from './password.js';
import type { TotpServiceImpl } from './totp-service.js';
import type { WhitelistServiceImpl } from './whitelist-service.js';

export type LoginResult =
  | { type: 'session'; tokens: SessionToken; isTempPassword: boolean; isAdmin: boolean }
  | { type: 'totp_required'; challengeId: string; userId: string }
  /** 비밀번호는 맞았지만 패스키로 로그인해야 하는 계정 (login의 needsPasskey) — 세션을 주지 않는다 */
  | { type: 'passkey_required'; userId: string };

export interface LoginOptions {
  /** 비밀번호가 맞고 TOTP가 없을 때 부른다. true면 비밀번호만으로는 들어오지 못하게 한다 */
  needsPasskey?: (userId: string) => Promise<boolean>;
}

export interface PasskeyLoginResult {
  tokens: SessionToken;
  email: string;
  isTempPassword: boolean;
  isAdmin: boolean;
}

export type PasswordRecoveryResult = {
  adminToken: string;
  userId: string;
};

export interface AdminUserSummary {
  id: string;
  email: string;
  isAdmin: boolean;
  isActive: boolean;
  isTempPassword: boolean;
  /** 이메일을 확인했는지. 메일 확인 없이 스스로 가입한 계정은 false (결정 #28 — 싱글 사인온이 저절로 붙지 않게) */
  emailVerified: boolean;
  /** 2단계 인증(TOTP)을 등록했는지 */
  totpEnabled: boolean;
  /** 등록한 패스키 수 */
  passkeyCount: number;
  createdAt: string;
}

export class UserAuthService {
  public constructor(
    private readonly db: DbProvider,
    private readonly jwtManager: JwtSessionManagerImpl,
    private readonly whitelist: WhitelistServiceImpl,
    private readonly totpService: TotpServiceImpl,
  ) {}

  // ── 로그인 ──────────────────────────────────────────────────────

  public async login(email: string, password: string, opts: LoginOptions = {}): Promise<LoginResult> {
    const allowed = await this.whitelist.isAllowed(email);
    if (!allowed) throw new Error('Email not allowed');

    type UserRow = {
      id: string;
      password_hash: string;
      is_temp_password: boolean;
      is_admin: boolean;
      is_active: boolean;
    };
    const [user] = await this.db.query<UserRow>(
      'SELECT id, password_hash, is_temp_password, is_admin, is_active FROM users WHERE email = $1',
      [email],
    );
    if (!user) throw new Error('Invalid credentials');

    const valid = await verifyPassword(password, user.password_hash);
    if (!valid) throw new Error('Invalid credentials');

    if (!user.is_active) throw new Error('Account is disabled');

    // TOTP 등록 여부 확인
    type TotpRow = { verified: boolean };
    const [totp] = await this.db.query<TotpRow>(
      'SELECT verified FROM totp_credentials WHERE user_id = $1 AND verified = TRUE',
      [user.id],
    );

    if (totp) {
      const challenge = await this.totpService.createLoginChallenge(user.id);
      return { type: 'totp_required', challengeId: challenge.challengeId, userId: user.id };
    }

    if (await opts.needsPasskey?.(user.id)) return { type: 'passkey_required', userId: user.id };

    const sessionId = crypto.randomUUID();
    const tokens = await this.jwtManager.issueTokens({ userId: user.id, sessionId });
    return { type: 'session', tokens, isTempPassword: user.is_temp_password, isAdmin: user.is_admin };
  }

  // ── TOTP 인증 완료 후 세션 발급 ──────────────────────────────────

  public async completeTotpLogin(
    challengeId: string,
    code: string,
  ): Promise<SessionToken & { isTempPassword: boolean; isAdmin: boolean }> {
    type ChallengeRow = { user_id: string };
    const [challenge] = await this.db.query<ChallengeRow>(
      'SELECT user_id FROM totp_challenges WHERE id = $1',
      [challengeId],
    );
    if (!challenge) throw new Error('Invalid or expired challenge');

    const verified = await this.totpService.verifyLoginChallenge(challengeId, code);
    if (!verified) throw new Error('Invalid OTP code');

    type UserRow = { is_temp_password: boolean; is_admin: boolean };
    const [user] = await this.db.query<UserRow>(
      'SELECT is_temp_password, is_admin FROM users WHERE id = $1',
      [challenge.user_id],
    );

    const sessionId = crypto.randomUUID();
    const tokens = await this.jwtManager.issueTokens({
      userId: challenge.user_id,
      sessionId,
    });
    return { ...tokens, isTempPassword: user?.is_temp_password ?? false, isAdmin: user?.is_admin ?? false };
  }

  // ── 패스키 확인 뒤 세션 발급 ─────────────────────────────────────

  /**
   * 패스키 서명을 이미 확인한 사용자에게 세션을 준다 (서명 확인은 부르는 쪽 — apps/api security/passkeys.ts).
   * 비밀번호 로그인과 같은 문지기를 거친다: 화이트리스트, 꺼진 계정.
   */
  public async completePasskeyLogin(userId: string): Promise<PasskeyLoginResult> {
    type UserRow = { email: string; is_temp_password: boolean; is_admin: boolean; is_active: boolean };
    const [user] = await this.db.query<UserRow>(
      'SELECT email, is_temp_password, is_admin, is_active FROM users WHERE id = $1',
      [userId],
    );
    if (!user) throw new Error('Invalid credentials');
    if (!(await this.whitelist.isAllowed(user.email))) throw new Error('Email not allowed');
    if (!user.is_active) throw new Error('Account is disabled');
    const tokens = await this.jwtManager.issueTokens({ userId, sessionId: crypto.randomUUID() });
    return { tokens, email: user.email, isTempPassword: user.is_temp_password, isAdmin: user.is_admin };
  }

  // ── 유저 생성 ────────────────────────────────────────────────────

  public async createUser(
    email: string,
    rawPassword: string,
    isTempPassword = false,
    isAdmin = false,
  ): Promise<string> {
    const passwordHash = await hashPassword(rawPassword);
    type Row = { id: string };
    const [row] = await this.db.query<Row>(
      `INSERT INTO users (email, password_hash, is_temp_password, is_admin)
       VALUES ($1, $2, $3, $4)
       RETURNING id`,
      [email, passwordHash, isTempPassword, isAdmin],
    );
    return row.id;
  }

  /**
   * 스스로 가입한 계정 (보안 탭 "회원가입 허용"). 일반 사용자·활성으로 만들고, 메일로 확인하지 않았으므로
   * 이메일은 "확인 안 됨"(email_verified = FALSE)으로 남긴다. 이메일은 소문자로 저장한다.
   */
  public async createSelfRegisteredUser(email: string, rawPassword: string): Promise<string> {
    const passwordHash = await hashPassword(rawPassword);
    type Row = { id: string };
    const [row] = await this.db.query<Row>(
      `INSERT INTO users (email, password_hash, is_temp_password, is_admin, is_active, email_verified)
       VALUES ($1, $2, FALSE, FALSE, TRUE, FALSE)
       RETURNING id`,
      [email.trim().toLowerCase(), passwordHash],
    );
    return row.id;
  }

  /** 대소문자를 무시하고 같은 이메일의 계정이 있는지 (가입 때 중복 확인) */
  public async emailTaken(email: string): Promise<boolean> {
    const rows = await this.db.query<{ id: string }>('SELECT id FROM users WHERE LOWER(email) = LOWER($1)', [
      email.trim(),
    ]);
    return rows.length > 0;
  }

  /** 2단계 인증(TOTP)을 등록(확인까지)했는지 */
  public async hasVerifiedTotp(userId: string): Promise<boolean> {
    const rows = await this.db.query<{ user_id: string }>(
      'SELECT user_id FROM totp_credentials WHERE user_id = $1 AND verified = TRUE',
      [userId],
    );
    return rows.length > 0;
  }

  /** 사용자 한 명의 요약 (없으면 null) */
  public async getUserSummary(userId: string): Promise<AdminUserSummary | null> {
    return (await this.listUsers()).find((u) => u.id === userId) ?? null;
  }

  // ── 비밀번호 변경 ─────────────────────────────────────────────────

  /** 지금 비밀번호가 맞는지 (비밀번호 바꾸기 전에 확인) */
  public async verifyCurrentPassword(userId: string, password: string): Promise<boolean> {
    type Row = { password_hash: string };
    const [user] = await this.db.query<Row>('SELECT password_hash FROM users WHERE id = $1', [userId]);
    if (!user) return false;
    return verifyPassword(password, user.password_hash);
  }

  public async changePassword(userId: string, newPassword: string): Promise<void> {
    const passwordHash = await hashPassword(newPassword);
    await this.db.query(
      'UPDATE users SET password_hash = $1, is_temp_password = FALSE, updated_at = NOW() WHERE id = $2',
      [passwordHash, userId],
    );
  }

  // ── 비밀번호 복구 — 관리자 토큰 발급 (SMTP 없이) ─────────────────

  public async issueRecoveryToken(userId: string): Promise<PasswordRecoveryResult> {
    const rawToken = crypto.randomBytes(32).toString('hex');
    const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
    const expiresAt = new Date(Date.now() + 30 * 60 * 1000).toISOString(); // 30분

    await this.db.query(
      `INSERT INTO password_recovery_tokens (user_id, token_hash, expires_at)
       VALUES ($1, $2, $3)`,
      [userId, tokenHash, expiresAt],
    );
    return { adminToken: rawToken, userId };
  }

  /** 복구 토큰으로 새 비밀번호를 정한다. 성공하면 그 사용자 id를 돌려준다. */
  public async consumeRecoveryToken(rawToken: string, newPassword: string): Promise<string> {
    const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');

    type Row = { id: string; user_id: string; expires_at: string; used: boolean };
    const [record] = await this.db.query<Row>(
      'SELECT id, user_id, expires_at, used FROM password_recovery_tokens WHERE token_hash = $1',
      [tokenHash],
    );
    if (!record) throw new Error('Invalid or expired recovery token');
    if (record.used) throw new Error('Recovery token already used');
    if (new Date(record.expires_at) < new Date()) throw new Error('Recovery token expired');

    await this.db.transaction(async (tx) => {
      await tx.query(
        'UPDATE password_recovery_tokens SET used = TRUE WHERE id = $1',
        [record.id],
      );
      const passwordHash = await hashPassword(newPassword);
      await tx.query(
        'UPDATE users SET password_hash = $1, is_temp_password = FALSE, updated_at = NOW() WHERE id = $2',
        [passwordHash, record.user_id],
      );
    });
    return record.user_id;
  }

  // ── 관리자: 사용자 관리 ─────────────────────────────────────────

  public async listUsers(): Promise<AdminUserSummary[]> {
    type Row = {
      id: string;
      email: string;
      is_admin: boolean;
      is_active: boolean;
      is_temp_password: boolean;
      email_verified: boolean;
      totp_enabled: boolean | number | null;
      passkey_count: string | number | null;
      created_at: string;
    };
    const rows = await this.db.query<Row>(
      `SELECT u.id, u.email, u.is_admin, u.is_active, u.is_temp_password, u.email_verified,
              (SELECT COUNT(*) FROM totp_credentials t WHERE t.user_id = u.id AND t.verified = TRUE) AS totp_enabled,
              (SELECT COUNT(*) FROM passkeys p WHERE p.user_id = u.id) AS passkey_count,
              u.created_at
       FROM users u
       ORDER BY u.created_at`,
    );
    return rows.map((r) => ({
      id: r.id,
      email: r.email,
      isAdmin: r.is_admin,
      isActive: r.is_active,
      isTempPassword: r.is_temp_password,
      emailVerified: r.email_verified,
      totpEnabled: Number(r.totp_enabled ?? 0) > 0,
      passkeyCount: Number(r.passkey_count ?? 0),
      createdAt: r.created_at,
    }));
  }

  public async findUserIdByEmail(email: string): Promise<string | null> {
    type Row = { id: string };
    const [row] = await this.db.query<Row>(
      'SELECT id FROM users WHERE email = $1',
      [email],
    );
    return row?.id ?? null;
  }

  public async findUserEmail(userId: string): Promise<string | null> {
    type Row = { email: string };
    const [row] = await this.db.query<Row>('SELECT email FROM users WHERE id = $1', [userId]);
    return row?.email ?? null;
  }

  public async isUserAdmin(userId: string): Promise<boolean> {
    type Row = { is_admin: boolean };
    const [row] = await this.db.query<Row>(
      'SELECT is_admin FROM users WHERE id = $1',
      [userId],
    );
    return row?.is_admin ?? false;
  }

  /** 관리자이면서 활성인지 — 마지막 활성 관리자 보호(countAdmins와 같은 기준)에 쓴다 */
  public async isUserActiveAdmin(userId: string): Promise<boolean> {
    type Row = { is_admin: boolean; is_active: boolean };
    const [row] = await this.db.query<Row>(
      'SELECT is_admin, is_active FROM users WHERE id = $1',
      [userId],
    );
    return Boolean(row?.is_admin) && Boolean(row?.is_active);
  }

  public async countAdmins(): Promise<number> {
    type Row = { count: string | number };
    const [row] = await this.db.query<Row>(
      'SELECT COUNT(*) AS count FROM users WHERE is_admin = TRUE AND is_active = TRUE',
    );
    return Number(row?.count ?? 0);
  }

  public async setUserActive(userId: string, isActive: boolean): Promise<void> {
    await this.db.query(
      'UPDATE users SET is_active = $1, updated_at = NOW() WHERE id = $2',
      [isActive, userId],
    );
  }

  public async setUserAdmin(userId: string, isAdmin: boolean): Promise<void> {
    await this.db.query(
      'UPDATE users SET is_admin = $1, updated_at = NOW() WHERE id = $2',
      [isAdmin, userId],
    );
  }

  public async deleteUser(userId: string): Promise<void> {
    // ON DELETE CASCADE가 sessions / totp_credentials / totp_challenges /
    // password_recovery_tokens / passkeys에 설정되어 있으므로 users 한 행 삭제로 정리됨.
    await this.db.query('DELETE FROM users WHERE id = $1', [userId]);
  }

  /**
   * 신규 사용자 생성 + 일회용 초대 토큰 발급.
   *
   * SMTP 미연결 단계의 기본 가입 흐름.
   * 비밀번호는 임의 hash로 채워 로그인 차단 → 사용자가 토큰으로 직접 비밀번호 설정.
   * 반환된 `inviteToken`은 1회만 화면에 표시하며 재호출 시 새 토큰을 발급한다.
   */
  public async createUserWithInvite(
    email: string,
    isAdmin = false,
  ): Promise<{ userId: string; inviteToken: string }> {
    const placeholderPassword = crypto.randomBytes(32).toString('hex');
    const userId = await this.createUser(email, placeholderPassword, true, isAdmin);
    const { adminToken } = await this.issueRecoveryToken(userId);
    return { userId, inviteToken: adminToken };
  }
}
