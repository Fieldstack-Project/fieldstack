import { z } from 'zod';

import type { PasskeySite, SystemSettingsService } from '@fieldstack/core' with { 'resolution-mode': 'import' };

// ── 가입·로그인 방식 (관리자 "보안" 탭, 5부 F5 ①, 결정 #28) ──────────────
//
// 값은 Core 설정 표(system_settings)에 키 하나씩 넣는다 (새 표 없음 — 백업·복원에 저절로 들어감).
//   auth.password_login  'true' | 'false'            비밀번호 로그인 (기본 켬)
//   auth.passkey_login   'true' | 'false'            패스키 로그인 (기본 꺼짐)
//   auth.passkey_rp_id   도메인 이름 | ''             패스키 Relying Party ID (비어 있으면 APP_URL·ALLOWED_ORIGINS·연 주소)
//   auth.passkey_origins JSON 배열                   패스키를 쓸 수 있는 오리진 (비어 있으면 위와 같음)
//   auth.registration    'true' | 'false'            스스로 가입 (기본 꺼짐 — 꺼져 있어도 초대 링크로는 가입할 수 있음)
//   auth.require_mfa     'true' | 'false'            2단계 인증 요구 (기본 꺼짐 — 결정 #23 "권장"이 기본)
//   auth.oidc_login      'true' | 'false'            싱글 사인온 (기본 꺼짐)
//   auth.oidc_trust_mfa  'true' | 'false'            싱글 사인온 로그인을 2단계 인증까지 마친 것으로 볼지 (기본 꺼짐)
//   auth.oidc_allow_private_http 'true' | 'false'    내부망 주소의 http 공급자 허용 (기본 꺼짐, 공인 주소는 켜도 https만)
//   auth.oidc_display_name · auth.oidc_issuer · auth.oidc_discovery_url · auth.oidc_client_id   공급자
// 공급자의 클라이언트 시크릿은 여기(AuthPolicy)에 넣지 않는다 — 화면으로 돌려주지 않는 값이라 oidc.ts가 암호문으로 따로 둔다.
//
// 잠김 방지: 쓸 수 있는 로그인 방법이 하나도 켜져 있지 않게는 바꿀 수 없다.
// 로그인 방법은 비밀번호·패스키·싱글 사인온이다. 패스키는 "패스키를 등록한 활성 관리자가 있을 때만", 싱글 사인온은
// "지금 설정으로 로그인에 성공한 적이 있고 연결한 활성 관리자가 있을 때만" 쓸 수 있는 방법으로 센다
// (결정 #28, 확인은 login-guard.ts).

export interface AuthPolicy {
  passwordLogin: boolean;
  passkeyLogin: boolean;
  registration: boolean;
  requireMfa: boolean;
  /** 패스키 주소 (값 검사·규칙은 core utils/passkey-address.ts) */
  passkeyRpId: string;
  passkeyOrigins: string[];
  oidcLogin: boolean;
  oidcTrustMfa: boolean;
  oidcAllowPrivateHttp: boolean;
  oidcDisplayName: string;
  oidcIssuer: string;
  /** 비어 있으면 <발급자>/.well-known/openid-configuration */
  oidcDiscoveryUrl: string;
  oidcClientId: string;
}

export const DEFAULT_AUTH_POLICY: AuthPolicy = {
  passwordLogin: true,
  passkeyLogin: false,
  registration: false,
  requireMfa: false,
  passkeyRpId: '',
  passkeyOrigins: [],
  oidcLogin: false,
  oidcTrustMfa: false,
  oidcAllowPrivateHttp: false,
  oidcDisplayName: '',
  oidcIssuer: '',
  oidcDiscoveryUrl: '',
  oidcClientId: '',
};

/** 보안 탭에 저장한 패스키 주소 */
export function savedPasskeySite(policy: AuthPolicy): PasskeySite {
  return { rpId: policy.passkeyRpId, origins: policy.passkeyOrigins };
}

const SWITCH_KEYS = {
  passwordLogin: 'auth.password_login',
  passkeyLogin: 'auth.passkey_login',
  registration: 'auth.registration',
  requireMfa: 'auth.require_mfa',
  oidcLogin: 'auth.oidc_login',
  oidcTrustMfa: 'auth.oidc_trust_mfa',
  oidcAllowPrivateHttp: 'auth.oidc_allow_private_http',
} as const;
const TEXT_KEYS = {
  passkeyRpId: 'auth.passkey_rp_id',
  oidcDisplayName: 'auth.oidc_display_name',
  oidcIssuer: 'auth.oidc_issuer',
  oidcDiscoveryUrl: 'auth.oidc_discovery_url',
  oidcClientId: 'auth.oidc_client_id',
} as const;
const PASSKEY_ORIGINS_KEY = 'auth.passkey_origins';

const SWITCHES = Object.keys(SWITCH_KEYS) as (keyof typeof SWITCH_KEYS)[];
const TEXTS = Object.keys(TEXT_KEYS) as (keyof typeof TEXT_KEYS)[];

export const AuthPolicyPatchSchema = z
  .object({
    passwordLogin: z.boolean().optional(),
    passkeyLogin: z.boolean().optional(),
    registration: z.boolean().optional(),
    requireMfa: z.boolean().optional(),
    // 내용은 라우트가 checkPasskeySite로 검사한다 (이유를 칸마다 알리려고)
    passkeyRpId: z.string().max(300).optional(),
    passkeyOrigins: z.array(z.string().max(300)).max(100).optional(),
    oidcLogin: z.boolean().optional(),
    oidcTrustMfa: z.boolean().optional(),
    oidcAllowPrivateHttp: z.boolean().optional(),
    // 내용은 라우트가 core checkOidcForm으로 검사한다
    oidcDisplayName: z.string().max(200).optional(),
    oidcIssuer: z.string().max(1000).optional(),
    oidcDiscoveryUrl: z.string().max(1000).optional(),
    oidcClientId: z.string().max(500).optional(),
    // 클라이언트 시크릿(oidcClientSecret)은 정책이 아니라서 라우트가 OidcSecretSchema로 따로 읽는다
    // 본문 PIN은 security/pin-step-up.ts가 읽는다 (여기서는 무시)
    pin: z.string().optional(),
  })
  .transform(({ pin: _pin, ...rest }) => rest);

export type AuthPolicyPatch = z.infer<typeof AuthPolicyPatchSchema>;

/** 새로 적은 클라이언트 시크릿. 비었거나 없으면 저장된 것을 그대로 둔다 (쓰기만 — 어떤 응답에도 나오지 않음) */
export const OidcSecretSchema = z
  .object({ oidcClientSecret: z.string().trim().max(2000).optional() })
  .transform((d) => d.oidcClientSecret || null);

/** 로그인 방법 하나 — 화면 목록과 잠김 방지 계산에 쓴다 */
export interface LoginMethod {
  id: 'password' | 'passkey' | 'oidc';
  label: string;
  enabled: boolean;
  /** 켜져 있으면 실제로 누군가 로그인할 수 있는지 (패스키는 등록한, 싱글 사인온은 연결한 관리자가 있어야 true가 됨) */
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

/** 싱글 사인온으로만 들어오는 서버에서 공급자 설정을 바꿀 때 — 새 설정이 되는지 아직 모르므로 */
export const OIDC_PROVIDER_LOCKOUT_MESSAGE =
  '싱글 사인온이 유일한 로그인 방법이라 공급자 설정을 바꿀 수 없습니다. 비밀번호 로그인을 먼저 켜고, 새 설정으로 관리자가 한 번 로그인한 뒤 다시 끄세요.';

/** 싱글 사인온으로만 들어오는 서버에서 "허용된 오리진"을 바꿔 지금 연 주소가 빠질 때 */
export const OIDC_SITE_LOCKOUT_MESSAGE =
  '싱글 사인온이 유일한 로그인 방법인데, 이렇게 바꾸면 지금 연 주소에서 싱글 사인온을 쓸 수 없게 됩니다. 허용된 오리진에 지금 주소를 넣거나 비밀번호 로그인을 먼저 켜세요.';

/** 싱글 사인온으로만 들어오는 서버에서 "내부망 http 공급자 허용"을 끌 때 */
export const OIDC_PRIVATE_HTTP_LOCKOUT_MESSAGE =
  '싱글 사인온이 유일한 로그인 방법이고 공급자가 내부망 http 주소라서 허용을 끌 수 없습니다. 비밀번호 로그인을 먼저 켜세요.';

export const MFA_SELF_REQUIRED_MESSAGE =
  '2단계 인증을 요구하려면 먼저 본인 계정에 2단계 인증(TOTP)이나 패스키를 등록하세요 (패스키는 패스키 로그인이 켜져 있을 때만). 켜는 순간 등록하지 않은 사용자는 등록해야 앱을 쓸 수 있습니다.';

export interface LoginFacts {
  /** 쓸 수 있는 패스키를 가진 활성 관리자 수 */
  adminsWithPasskey: number;
  /** 지금 공급자의 계정을 연결한 활성 관리자 수 (설정이 되는 것을 확인하지 못했으면 0) */
  adminsWithOidc: number;
}

export function loginMethods(policy: AuthPolicy, facts: LoginFacts): LoginMethod[] {
  return [
    { id: 'password', label: '비밀번호 로그인', enabled: policy.passwordLogin, usable: true },
    { id: 'passkey', label: '패스키 로그인', enabled: policy.passkeyLogin, usable: facts.adminsWithPasskey > 0 },
    { id: 'oidc', label: '싱글 사인온(OIDC)', enabled: policy.oidcLogin, usable: facts.adminsWithOidc > 0 },
  ];
}

/** 켜져 있고 실제로 쓸 수 있는 로그인 방법이 하나라도 있는지 */
export function hasUsableLoginMethod(policy: AuthPolicy, facts: LoginFacts): boolean {
  return loginMethods(policy, facts).some((m) => m.enabled && m.usable);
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
    const value: AuthPolicy = { ...DEFAULT_AUTH_POLICY };
    await Promise.all([
      ...SWITCHES.map(async (k) => {
        value[k] = await this.settings.getBoolean(SWITCH_KEYS[k], DEFAULT_AUTH_POLICY[k]);
      }),
      ...TEXTS.map(async (k) => {
        value[k] = (await this.settings.get(TEXT_KEYS[k])) ?? '';
      }),
      this.settings.get(PASSKEY_ORIGINS_KEY).then((raw) => {
        value.passkeyOrigins = parseOrigins(raw);
      }),
    ]);
    this.cache = { value, at: this.now() };
    return value;
  }

  /** 바꾼 뒤의 값을 계산만 한다 (저장하지 않음) */
  public async preview(patch: AuthPolicyPatch): Promise<AuthPolicy> {
    const next: AuthPolicy = { ...(await this.get()) };
    for (const k of SWITCHES) next[k] = patch[k] ?? next[k];
    for (const k of TEXTS) next[k] = patch[k] ?? next[k];
    next.passkeyOrigins = patch.passkeyOrigins ?? next.passkeyOrigins;
    return next;
  }

  public async save(next: AuthPolicy): Promise<void> {
    for (const k of SWITCHES) await this.settings.setBoolean(SWITCH_KEYS[k], next[k]);
    for (const k of TEXTS) await this.settings.set(TEXT_KEYS[k], next[k]);
    await this.settings.set(PASSKEY_ORIGINS_KEY, JSON.stringify(next.passkeyOrigins));
    this.cache = null;
  }

  public invalidate(): void {
    this.cache = null;
  }
}

export function samePasskeySite(a: AuthPolicy, b: AuthPolicy): boolean {
  return a.passkeyRpId === b.passkeyRpId && a.passkeyOrigins.join('\n') === b.passkeyOrigins.join('\n');
}

/** 감사 로그에 남길 짧은 설명 (바뀐 것만). 시크릿은 값 없이 바뀌었는지만 */
export function describePolicyChange(before: AuthPolicy, after: AuthPolicy, secretChanged = false): string {
  const parts: string[] = [];
  if (before.passwordLogin !== after.passwordLogin) parts.push(`비밀번호 로그인 ${after.passwordLogin ? '켬' : '끔'}`);
  if (before.passkeyLogin !== after.passkeyLogin) parts.push(`패스키 로그인 ${after.passkeyLogin ? '켬' : '끔'}`);
  if (before.registration !== after.registration) parts.push(`회원가입 ${after.registration ? '켬' : '끔(초대 링크만)'}`);
  if (before.requireMfa !== after.requireMfa) parts.push(`2단계 인증 요구 ${after.requireMfa ? '켬' : '끔'}`);
  if (before.passkeyRpId !== after.passkeyRpId)
    parts.push(`패스키 RP ID ${before.passkeyRpId || '(비움)'} → ${after.passkeyRpId || '(비움)'}`);
  if (before.passkeyOrigins.join('\n') !== after.passkeyOrigins.join('\n'))
    parts.push(`패스키 허용된 오리진 ${before.passkeyOrigins.join(' ') || '(비움)'} → ${after.passkeyOrigins.join(' ') || '(비움)'}`);
  if (before.oidcLogin !== after.oidcLogin) parts.push(`싱글 사인온 ${after.oidcLogin ? '켬' : '끔'}`);
  if (before.oidcTrustMfa !== after.oidcTrustMfa) parts.push(`싱글 사인온을 2단계 인증으로 인정 ${after.oidcTrustMfa ? '켬' : '끔'}`);
  if (before.oidcAllowPrivateHttp !== after.oidcAllowPrivateHttp)
    parts.push(`싱글 사인온 내부망 http 공급자 허용 ${after.oidcAllowPrivateHttp ? '켬' : '끔'}`);
  const texts = {
    oidcDisplayName: '표시 이름',
    oidcIssuer: '발급자',
    oidcDiscoveryUrl: 'Discovery URL',
    oidcClientId: '클라이언트 ID',
  } as const;
  for (const k of Object.keys(texts) as (keyof typeof texts)[])
    if (before[k] !== after[k]) parts.push(`싱글 사인온 ${texts[k]} ${before[k] || '(비움)'} → ${after[k] || '(비움)'}`);
  if (secretChanged) parts.push(after.oidcClientId ? '싱글 사인온 클라이언트 시크릿 바꿈' : '싱글 사인온 클라이언트 시크릿 지움');
  return parts.length > 0 ? parts.join(', ') : '바뀐 것 없음';
}
