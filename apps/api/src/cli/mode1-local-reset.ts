import os from 'node:os';

import type { DbProvider } from '@fieldstack/core' with { 'resolution-mode': 'import' };

import { AuditLogService } from '../audit/service';
import { AuthPolicyService } from '../security/auth-policy';

// ── Mode 1: 서버 셸에서 관리자 재설정 (볼트 technical/04-authentication.md 4절) ─────
//
// 로그인 비밀번호와 관리자 PIN을 둘 다 잊어 웹으로는 들어갈 수 없을 때의 마지막 방법.
// 서버에 직접 들어온 사람(셸)만 쓸 수 있다 — 웹 API로는 부를 수 없다.
//
//   - 데이터는 그대로 두고 인증 정보만 다시 정한다.
//   - 대상 계정의 비밀번호를 새로 정하는 일회용 복구 토큰(30분)을 만들어 화면에 한 번만 보여 준다.
//     DB에는 해시만 남는다. 지금 비밀번호는 토큰을 쓸 때까지 그대로다 (명령만 치고 끝내도 잠기지 않게).
//   - 그 사용자의 로그인(모든 기기)을 끊는다.
//   - --clear-pin이면 관리자 PIN을 지운다 → 다음에 관리자가 중요한 동작을 할 때 새 PIN을 정한다.
//   - 비밀번호 로그인이 꺼져 있으면 다시 켠다 (복구 토큰은 비밀번호로 들어가는 길이므로).
//   - 패스키는 지우지 않는다. --clear-passkeys면 그 사용자의 패스키를 모두 지운다 (기기를 잃어버렸을 때).
//   - 싱글 사인온 연결도 지우지 않는다. 다만 "싱글 사인온을 2단계 인증으로 인정" 때문에 새 비밀번호로 들어갈 수 없게 되면 그 인정을 끈다.
//   - 대상이 비활성 계정이면 다시 켠다 (들어갈 수 있게 하려는 명령이므로).
//   - 감사 로그(account.reset.local)에 실행한 OS 사용자·대상·시간·"서버 셸"을 남긴다. 토큰·PIN 값은 남기지 않는다.

export interface LocalResetOptions {
  /** 대상 계정 이메일. 없으면 활성 관리자가 한 명일 때 그 사람 */
  email?: string;
  /** 관리자 PIN도 지울지 */
  clearPin: boolean;
  /** 이 사용자의 패스키도 모두 지울지 (기본: 그대로 둠) */
  clearPasskeys?: boolean;
}

export interface LocalResetResult {
  userId: string;
  email: string;
  isAdmin: boolean;
  /** 화면에 한 번만 보여 줄 복구 토큰 */
  token: string;
  expiresInMinutes: number;
  revokedSessions: number;
  pinCleared: boolean;
  reactivated: boolean;
  /** 꺼져 있던 비밀번호 로그인을 다시 켰는지 */
  passwordLoginEnabled: boolean;
  /** "싱글 사인온을 2단계 인증으로 인정"을 껐는지 (켜 두면 이 계정은 싱글 사인온으로만 들어갈 수 있어서) */
  oidcTrustDisabled: boolean;
  passkeysCleared: number;
  passkeysLeft: number;
  /** 2단계 인증 요구 때문에, 새 비밀번호를 정해도 남은 패스키로만 들어갈 수 있는지 */
  needsPasskey: boolean;
  auditRecorded: boolean;
}

export type LocalResetErrorCode = 'USER_NOT_FOUND' | 'NO_ADMIN' | 'MANY_ADMINS';

export class LocalResetError extends Error {
  public constructor(
    public readonly code: LocalResetErrorCode,
    message: string,
    /** MANY_ADMINS일 때 고를 수 있는 관리자 이메일 */
    public readonly candidates: string[] = [],
  ) {
    super(message);
    this.name = 'LocalResetError';
  }
}

type UserRow = {
  id: string;
  email: string;
  is_admin: boolean | number;
  is_active: boolean | number;
};

async function findTarget(db: DbProvider, email: string | undefined): Promise<UserRow> {
  if (email) {
    const [row] = await db.query<UserRow>(
      'SELECT id, email, is_admin, is_active FROM users WHERE LOWER(email) = LOWER($1)',
      [email.trim()],
    );
    if (!row) throw new LocalResetError('USER_NOT_FOUND', `이 이메일의 계정이 없습니다: ${email}`);
    return row;
  }
  const admins = await db.query<UserRow>(
    'SELECT id, email, is_admin, is_active FROM users WHERE is_admin = TRUE ORDER BY created_at',
  );
  const active = admins.filter((a) => Boolean(a.is_active));
  if (active.length === 1) return active[0]!;
  if (active.length === 0 && admins.length === 1) return admins[0]!;
  if (admins.length === 0) throw new LocalResetError('NO_ADMIN', '관리자 계정이 없습니다. --email로 계정을 고르세요.');
  throw new LocalResetError(
    'MANY_ADMINS',
    '관리자가 여러 명입니다. --email로 재설정할 계정을 고르세요.',
    (active.length > 0 ? active : admins).map((a) => a.email),
  );
}

/** 이 버전의 마이그레이션을 아직 하지 않은 DB에는 표가 없을 수 있다 */
async function hasTable(db: DbProvider, table: 'audit_log' | 'passkeys' | 'system_settings' | 'oidc_identities'): Promise<boolean> {
  try {
    await db.query(`SELECT * FROM ${table} WHERE 1 = 0`);
    return true;
  } catch {
    return false;
  }
}

/** 실행한 OS 사용자 이름 (모르면 '알 수 없음') */
function osUser(): string {
  try {
    return os.userInfo().username || '알 수 없음';
  } catch {
    return '알 수 없음';
  }
}

export async function runLocalAdminReset(db: DbProvider, opts: LocalResetOptions): Promise<LocalResetResult> {
  const core = await import('@fieldstack/core');
  const target = await findTarget(db, opts.email);

  // 서비스는 core 것을 그대로 쓴다 (JWT 비밀값은 세션 끊기에 필요 없음 — 서명하지 않음)
  const jwtManager = new core.JwtSessionManagerImpl(db, 'cli-unused', 'cli-unused');
  const totp = new core.TotpServiceImpl(db, 'Fieldstack');
  const userAuth = new core.UserAuthService(db, jwtManager, totp);
  const adminPin = new core.AdminPinServiceImpl(db);

  const reactivated = !target.is_active;
  if (reactivated) await userAuth.setUserActive(target.id, true);
  const revokedSessions = await jwtManager.revokeUserSessions(target.id);
  const { adminToken } = await userAuth.issueRecoveryToken(target.id);
  let pinCleared = false;
  if (opts.clearPin) {
    await adminPin.clearPin();
    pinCleared = true;
  }

  let passkeysLeft = 0;
  let passkeysCleared = 0;
  if (await hasTable(db, 'passkeys')) {
    passkeysLeft = (await db.query('SELECT id FROM passkeys WHERE user_id = $1', [target.id])).length;
    if (opts.clearPasskeys && passkeysLeft > 0) {
      await db.query('DELETE FROM passkeys WHERE user_id = $1', [target.id]);
      passkeysCleared = passkeysLeft;
      passkeysLeft = 0;
    }
  }

  let passwordLoginEnabled = false;
  let oidcTrustDisabled = false;
  let needsPasskey = false;
  if (await hasTable(db, 'system_settings')) {
    const authPolicy = new AuthPolicyService(new core.SystemSettingsService(db));
    const policy = await authPolicy.get();
    const totpMissing = policy.requireMfa && !(await userAuth.hasVerifiedTotp(target.id));
    passwordLoginEnabled = !policy.passwordLogin;
    oidcTrustDisabled =
      totpMissing &&
      policy.oidcTrustMfa &&
      (await hasTable(db, 'oidc_identities')) &&
      (await db.query('SELECT id FROM oidc_identities WHERE user_id = $1', [target.id])).length > 0;
    if (passwordLoginEnabled || oidcTrustDisabled)
      await authPolicy.save({ ...policy, passwordLogin: true, oidcTrustMfa: policy.oidcTrustMfa && !oidcTrustDisabled });
    needsPasskey = totpMissing && policy.passkeyLogin && passkeysLeft > 0;
  }

  let auditRecorded = false;
  if (await hasTable(db, 'audit_log')) {
    const audit = new AuditLogService(db);
    await audit.record({
      action: 'account.reset.local',
      actor: null,
      target: `user:${target.id} ${target.email}`,
      ip: '서버 셸 (로컬)',
      userAgent: `fieldstack reset-admin — OS 사용자 ${osUser()}`,
      detail: [
        '비밀번호 설정 토큰 발급(30분)',
        `로그인 ${revokedSessions}개 끊음`,
        pinCleared ? '관리자 PIN 지움' : '관리자 PIN 그대로',
        reactivated ? '비활성 계정을 다시 켬' : null,
        passwordLoginEnabled ? '꺼져 있던 비밀번호 로그인을 다시 켬' : null,
        oidcTrustDisabled ? '싱글 사인온을 2단계 인증으로 인정하던 설정을 끔' : null,
        passkeysCleared > 0 ? `패스키 ${passkeysCleared}개 지움` : null,
      ]
        .filter(Boolean)
        .join(', '),
    });
    auditRecorded = true;
  }

  return {
    userId: target.id,
    email: target.email,
    isAdmin: Boolean(target.is_admin),
    token: adminToken,
    expiresInMinutes: 30,
    revokedSessions,
    pinCleared,
    reactivated,
    passwordLoginEnabled,
    oidcTrustDisabled,
    passkeysCleared,
    passkeysLeft,
    needsPasskey,
    auditRecorded,
  };
}
