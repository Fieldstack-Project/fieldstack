import { z } from 'zod';

import type { PasskeySite, SystemSettingsService } from '@fieldstack/core' with { 'resolution-mode': 'import' };

// ── 가입·로그인 방식 (관리자 "보안" 탭, 5부 F5 ①, 결정 #28) ──────────────
//
// 값은 Core 설정 표(system_settings)에 키 하나씩 넣는다 (새 표 없음 — 백업·복원에 저절로 들어감).
//   auth.password_login  'true' | 'false'            비밀번호 로그인 (기본 켬)
//   auth.passkey_login   'true' | 'false'            패스키 로그인 (기본 꺼짐)
//   auth.passkey_rp_id   도메인 이름 | ''             패스키 Relying Party ID (비어 있으면 PUBLIC_URL·연 주소)
//   auth.passkey_origins JSON 배열                   패스키를 쓸 수 있는 오리진 (비어 있으면 위와 같음)
//   auth.registration    'off' | 'whitelist' | 'open' 회원가입 허용 (기본 off = 초대 링크만)
//   auth.require_mfa     'true' | 'false'            2단계 인증 요구 (기본 꺼짐 — 결정 #23 "권장"이 기본)
//
// 잠김 방지: 쓸 수 있는 로그인 방법이 하나도 켜져 있지 않게는 바꿀 수 없다.
// 로그인 방법은 비밀번호·패스키다. 패스키는 "패스키를 등록한 활성 관리자가 있을 때만" 쓸 수 있는 방법으로 센다
// (결정 #28, 확인은 login-guard.ts). 싱글 사인온(F5 ③)이 들어오면 loginMethods()에 더한다.

export const REGISTRATION_MODES = ['off', 'whitelist', 'open'] as const;
export type RegistrationMode = (typeof REGISTRATION_MODES)[number];

export interface AuthPolicy {
  passwordLogin: boolean;
  passkeyLogin: boolean;
  registration: RegistrationMode;
  requireMfa: boolean;
  /** 패스키 주소 (값 검사·규칙은 core utils/passkey-address.ts) */
  passkeyRpId: string;
  passkeyOrigins: string[];
}

export const DEFAULT_AUTH_POLICY: AuthPolicy = {
  passwordLogin: true,
  passkeyLogin: false,
  registration: 'off',
  requireMfa: false,
  passkeyRpId: '',
  passkeyOrigins: [],
};

/** 보안 탭에 저장한 패스키 주소 */
export function savedPasskeySite(policy: AuthPolicy): PasskeySite {
  return { rpId: policy.passkeyRpId, origins: policy.passkeyOrigins };
}

const KEYS = {
  passwordLogin: 'auth.password_login',
  passkeyLogin: 'auth.passkey_login',
  registration: 'auth.registration',
  requireMfa: 'auth.require_mfa',
  passkeyRpId: 'auth.passkey_rp_id',
  passkeyOrigins: 'auth.passkey_origins',
} as const;

export const AuthPolicyPatchSchema = z
  .object({
    passwordLogin: z.boolean().optional(),
    passkeyLogin: z.boolean().optional(),
    registration: z.enum(REGISTRATION_MODES).optional(),
    requireMfa: z.boolean().optional(),
    // 내용은 라우트가 checkPasskeySite로 검사한다 (이유를 칸마다 알리려고)
    passkeyRpId: z.string().max(300).optional(),
    passkeyOrigins: z.array(z.string().max(300)).max(100).optional(),
    // 본문 PIN은 security/pin-step-up.ts가 읽는다 (여기서는 무시)
    pin: z.string().optional(),
  })
  .transform(({ pin: _pin, ...rest }) => rest);

export type AuthPolicyPatch = z.infer<typeof AuthPolicyPatchSchema>;

/** 로그인 방법 하나 — 화면 목록과 잠김 방지 계산에 쓴다 */
export interface LoginMethod {
  id: 'password' | 'passkey';
  label: string;
  enabled: boolean;
  /** 켜져 있으면 실제로 누군가 로그인할 수 있는지 (패스키는 등록한 관리자가 있어야 true가 됨) */
  usable: boolean;
}

/** 오너 문구 (결정 #28) */
export const LAST_LOGIN_METHOD_MESSAGE =
  '모든 로그인 방법을 비활성화할 수는 없습니다. 최소한 하나의 로그인 방법은 활성화된 상태로 유지되어야 합니다.';
export const LAST_LOGIN_METHOD_MESSAGE_EN =
  'You cannot disable every sign-in method. At least one sign-in method must stay enabled.';

/** 비밀번호 로그인이 꺼진 채로 패스키 주소를 바꿔 아무도 못 들어오게 될 때 */
export const PASSKEY_SITE_LOCKOUT_MESSAGE =
  '비밀번호 로그인이 꺼져 있어, 이 주소로 바꾸면 로그인할 수 있는 관리자가 한 명도 없게 됩니다. 비밀번호 로그인을 먼저 켜고, 새 주소에서 패스키를 등록한 뒤 다시 끄세요.';

export const MFA_SELF_REQUIRED_MESSAGE =
  '2단계 인증을 요구하려면 먼저 본인 계정에 2단계 인증(TOTP)이나 패스키를 등록하세요 (패스키는 패스키 로그인이 켜져 있을 때만). 켜는 순간 등록하지 않은 사용자는 등록해야 앱을 쓸 수 있습니다.';

export interface LoginFacts {
  /** 쓸 수 있는 패스키를 가진 활성 관리자 수 */
  adminsWithPasskey: number;
}

export function loginMethods(policy: AuthPolicy, facts: LoginFacts): LoginMethod[] {
  return [
    { id: 'password', label: '비밀번호 로그인', enabled: policy.passwordLogin, usable: true },
    { id: 'passkey', label: '패스키 로그인', enabled: policy.passkeyLogin, usable: facts.adminsWithPasskey > 0 },
  ];
}

/** 켜져 있고 실제로 쓸 수 있는 로그인 방법이 하나라도 있는지 */
export function hasUsableLoginMethod(policy: AuthPolicy, facts: LoginFacts): boolean {
  return loginMethods(policy, facts).some((m) => m.enabled && m.usable);
}

function parseMode(value: string | null): RegistrationMode {
  return (REGISTRATION_MODES as readonly string[]).includes(value ?? '') ? (value as RegistrationMode) : 'off';
}

function parseOrigins(value: string | null): string[] {
  try {
    const parsed: unknown = JSON.parse(value ?? '[]');
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

export class AuthPolicyService {
  private cache: { value: AuthPolicy; at: number } | null = null;

  public constructor(
    private readonly settings: SystemSettingsService,
    /** 읽은 값을 잠깐 기억하는 시간 (ms) — 2단계 인증 요구는 요청마다 보므로 */
    private readonly cacheMs = 5_000,
    private readonly now: () => number = Date.now,
  ) {}

  public async get(): Promise<AuthPolicy> {
    if (this.cache && this.now() - this.cache.at < this.cacheMs) return this.cache.value;
    const [passwordLogin, passkeyLogin, registration, requireMfa, passkeyRpId, passkeyOrigins] = await Promise.all([
      this.settings.getBoolean(KEYS.passwordLogin, DEFAULT_AUTH_POLICY.passwordLogin),
      this.settings.getBoolean(KEYS.passkeyLogin, DEFAULT_AUTH_POLICY.passkeyLogin),
      this.settings.get(KEYS.registration),
      this.settings.getBoolean(KEYS.requireMfa, DEFAULT_AUTH_POLICY.requireMfa),
      this.settings.get(KEYS.passkeyRpId),
      this.settings.get(KEYS.passkeyOrigins),
    ]);
    const value: AuthPolicy = {
      passwordLogin,
      passkeyLogin,
      registration: parseMode(registration),
      requireMfa,
      passkeyRpId: passkeyRpId ?? '',
      passkeyOrigins: parseOrigins(passkeyOrigins),
    };
    this.cache = { value, at: this.now() };
    return value;
  }

  /** 바꾼 뒤의 값을 계산만 한다 (저장하지 않음) */
  public async preview(patch: AuthPolicyPatch): Promise<AuthPolicy> {
    const current = await this.get();
    return {
      passwordLogin: patch.passwordLogin ?? current.passwordLogin,
      passkeyLogin: patch.passkeyLogin ?? current.passkeyLogin,
      registration: patch.registration ?? current.registration,
      requireMfa: patch.requireMfa ?? current.requireMfa,
      passkeyRpId: patch.passkeyRpId ?? current.passkeyRpId,
      passkeyOrigins: patch.passkeyOrigins ?? current.passkeyOrigins,
    };
  }

  public async save(next: AuthPolicy): Promise<void> {
    await this.settings.setBoolean(KEYS.passwordLogin, next.passwordLogin);
    await this.settings.setBoolean(KEYS.passkeyLogin, next.passkeyLogin);
    await this.settings.set(KEYS.registration, next.registration);
    await this.settings.setBoolean(KEYS.requireMfa, next.requireMfa);
    await this.settings.set(KEYS.passkeyRpId, next.passkeyRpId);
    await this.settings.set(KEYS.passkeyOrigins, JSON.stringify(next.passkeyOrigins));
    this.cache = null;
  }

  public invalidate(): void {
    this.cache = null;
  }
}

export function samePasskeySite(a: AuthPolicy, b: AuthPolicy): boolean {
  return a.passkeyRpId === b.passkeyRpId && a.passkeyOrigins.join('\n') === b.passkeyOrigins.join('\n');
}

/** 감사 로그에 남길 짧은 설명 (바뀐 것만) */
export function describePolicyChange(before: AuthPolicy, after: AuthPolicy): string {
  const mode: Record<RegistrationMode, string> = { off: '끔(초대 링크만)', whitelist: '화이트리스트만', open: '누구나' };
  const parts: string[] = [];
  if (before.passwordLogin !== after.passwordLogin) parts.push(`비밀번호 로그인 ${after.passwordLogin ? '켬' : '끔'}`);
  if (before.passkeyLogin !== after.passkeyLogin) parts.push(`패스키 로그인 ${after.passkeyLogin ? '켬' : '끔'}`);
  if (before.registration !== after.registration) parts.push(`회원가입 ${mode[before.registration]} → ${mode[after.registration]}`);
  if (before.requireMfa !== after.requireMfa) parts.push(`2단계 인증 요구 ${after.requireMfa ? '켬' : '끔'}`);
  if (before.passkeyRpId !== after.passkeyRpId)
    parts.push(`패스키 RP ID ${before.passkeyRpId || '(비움)'} → ${after.passkeyRpId || '(비움)'}`);
  if (before.passkeyOrigins.join('\n') !== after.passkeyOrigins.join('\n'))
    parts.push(`패스키 허용된 오리진 ${before.passkeyOrigins.join(' ') || '(비움)'} → ${after.passkeyOrigins.join(' ') || '(비움)'}`);
  return parts.length > 0 ? parts.join(', ') : '바뀐 것 없음';
}
