import {
  browserSupportsWebAuthn,
  startAuthentication,
  startRegistration,
  WebAuthnError,
} from '@simplewebauthn/browser';
import type { TFunction } from 'i18next';

import {
  checkPasskeyAddress,
  type PasskeyAddressIssue,
  type PasskeySite,
} from '@fieldstack/core/browser';

// 패스키(WebAuthn) 화면 공용 — 브라우저 창 부르기, 지금 주소에서 쓸 수 있는지, 오류 문구 (5부 F5 ②).
// 주소 규칙은 서버와 같은 함수(core checkPasskeyAddress)로 본다.

export type AddressIssue = PasskeyAddressIssue | 'host_mismatch';

export interface PasskeyItem {
  id: string;
  name: string;
  rpId: string;
  synced: boolean;
  createdAt: string;
  lastUsedAt: string | null;
}

export interface ConfirmMethods {
  password: boolean;
  totp: boolean;
  passkey: boolean;
  /** 싱글 사인온으로 다시 로그인 */
  oidc: boolean;
}

/** GET /auth/passkey */
export interface PasskeyOverview {
  enabled: boolean;
  /** 패스키를 쓰기로 정해 둔 주소 (둘 다 비어 있으면 정하지 않음) */
  site: PasskeySite;
  passkeys: PasskeyItem[];
  confirmMethods: ConfirmMethods;
}

/** 패스키를 등록·삭제하거나 싱글 사인온 연결을 해제하면 보안 탭이 다시 읽게 알린다 */
export const PASSKEYS_CHANGED_EVENT = 'fs-passkeys-changed';

/** 패스키로 로그인하거나 가입하면 서버가 주는 세션 */
export interface PasskeySession {
  tokens: { accessToken: string; refreshToken: string };
  email: string;
  isAdmin: boolean;
  isTempPassword: boolean;
}

export const originQuery = (): string => `?origin=${encodeURIComponent(window.location.origin)}`;

export type PasskeyBlock = AddressIssue | 'unsupported' | null;

/** 이 브라우저·주소에서 패스키를 쓸 수 없으면 그 이유, 쓸 수 있으면 null */
export function passkeyBlock(site: PasskeySite = { rpId: '', origins: [] }): PasskeyBlock {
  const address = checkPasskeyAddress(window.location.origin, site);
  if (!address.ok) return address.issue;
  return browserSupportsWebAuthn() ? null : 'unsupported';
}

/** 정해 둔 주소를 화면에 적을 글자. 정하지 않았으면 빈 글자 */
export function passkeySiteText(site: PasskeySite): string {
  if (site.origins.length > 0) return site.origins.join(', ');
  return site.rpId ? `https://${site.rpId}` : '';
}

/** site는 로그인한 화면에서만 안다 (로그인 전에는 알리지 않음) */
export function passkeyBlockText(
  t: TFunction,
  block: NonNullable<PasskeyBlock>,
  site: PasskeySite | null = null,
): string {
  const address = site ? passkeySiteText(site) : '';
  switch (block) {
    case 'insecure':
      return t('passkeys.block.insecure');
    case 'ip_address':
      return t('passkeys.block.ipAddress');
    case 'other_address':
      return address
        ? t('passkeys.block.otherAddress', { address })
        : t('passkeys.block.otherAddressUnknown');
    case 'host_mismatch':
      return t('passkeys.block.hostMismatch');
    case 'unsupported':
      return t('passkeys.block.unsupported');
    default:
      return t('passkeys.block.invalid');
  }
}

interface ErrorBody {
  code?: string;
  issue?: AddressIssue;
}

/** 서버가 거절한 이유를 화면 언어로 */
export function passkeyServerError(t: TFunction, status: number, body: ErrorBody): string {
  if (status === 429) return t('passkeys.errors.locked');
  switch (body.code) {
    case 'PASSKEY_ADDRESS':
      return passkeyBlockText(t, body.issue ?? 'invalid');
    case 'PASSKEY_LOGIN_DISABLED':
      return t('passkeys.errors.disabled');
    case 'PASSKEY_EXPIRED':
      return t('passkeys.errors.expired');
    case 'PASSKEY_UNKNOWN':
      return t('passkeys.errors.unknown');
    case 'PASSKEY_CLONED':
      return t('passkeys.errors.cloned');
    case 'PASSKEY_INVALID':
      return t('passkeys.errors.invalid');
    case 'PASSKEY_EXISTS':
      return t('passkeys.errors.exists');
    case 'PASSKEY_LIMIT':
      return t('passkeys.errors.limit');
    case 'ACCOUNT_DISABLED':
      return t('passkeys.errors.accountDisabled');
    case 'LAST_LOGIN_METHOD':
      return t('adminSecurity.lastLoginMethod');
    case 'CONFIRM_FAILED':
      return t('passkeys.confirm.failed');
    default:
      return t('passkeys.errors.server');
  }
}

/** 브라우저·기기의 패스키 창이 실패한 이유를 화면 언어로 */
export function passkeyDeviceError(t: TFunction, err: unknown): string {
  if (err instanceof WebAuthnError) {
    switch (err.code) {
      case 'ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED':
        return t('passkeys.errors.alreadyOnDevice');
      case 'ERROR_AUTHENTICATOR_MISSING_USER_VERIFICATION_SUPPORT':
      case 'ERROR_AUTHENTICATOR_MISSING_DISCOVERABLE_CREDENTIAL_SUPPORT':
      case 'ERROR_AUTHENTICATOR_NO_SUPPORTED_PUBKEYCREDPARAMS_ALG':
        return t('passkeys.errors.deviceUnfit');
      case 'ERROR_INVALID_DOMAIN':
      case 'ERROR_INVALID_RP_ID':
        return t('passkeys.block.invalid');
      default:
        break;
    }
  }
  // 취소·시간 초과·맞는 패스키 없음은 브라우저가 구분해 주지 않는다 (NotAllowedError)
  const name = err instanceof Error ? err.name : '';
  return name === 'NotAllowedError' || name === 'AbortError'
    ? t('passkeys.errors.cancelled')
    : t('passkeys.errors.device');
}

type Fetcher = (input: string, init?: RequestInit) => Promise<Response>;
type Ceremony<T> = { ok: true; value: T } | { ok: false; code?: string; error: string };

interface ApiBody<T> extends ErrorBody {
  success?: boolean;
  data?: T;
}

export async function postPasskey<T>(
  t: TFunction,
  send: Fetcher,
  url: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<Ceremony<T>> {
  try {
    const res = await send(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
    const json = (await res.json().catch(() => ({}))) as ApiBody<T>;
    if (res.ok && json.success && json.data !== undefined) return { ok: true, value: json.data };
    return {
      ok: false,
      error: passkeyServerError(t, res.status, json),
      ...(json.code ? { code: json.code } : {}),
    };
  } catch {
    return { ok: false, error: t('passkeys.errors.server') };
  }
}

/** 서버에서 챌린지를 받아 기기 창을 띄우고, 서명을 verifyBody와 함께 verifyUrl로 보낸다 (로그인·본인 확인 공용) */
export async function assertPasskey<T>(
  t: TFunction,
  send: Fetcher,
  optionsUrl: string,
  verifyUrl: string,
  verifyBody: Record<string, unknown> = {},
): Promise<Ceremony<T>> {
  type Start = {
    challengeId: string;
    options: Parameters<typeof startAuthentication>[0]['optionsJSON'];
  };
  const start = await postPasskey<Start>(t, send, optionsUrl, {});
  if (!start.ok) return start;
  let response: Awaited<ReturnType<typeof startAuthentication>>;
  try {
    response = await startAuthentication({ optionsJSON: start.value.options });
  } catch (err) {
    return { ok: false, error: passkeyDeviceError(t, err) };
  }
  return postPasskey<T>(t, send, verifyUrl, {
    ...verifyBody,
    challengeId: start.value.challengeId,
    response,
  });
}

/** 이 기기에 새 패스키를 만들어 등록한다. identity: 본인 확인 증표 */
export async function registerPasskey(
  t: TFunction,
  send: Fetcher,
  name: string,
  identity: string,
): Promise<Ceremony<unknown>> {
  return createPasskey(t, send, {
    optionsUrl: '/auth/passkey/register/options',
    optionsBody: {},
    verifyUrl: '/auth/passkey/register/verify',
    verifyBody: { name },
    headers: { 'X-Identity-Token': identity },
  });
}

/** 서버에서 조건을 받아 기기에 새 패스키를 만들고 확인을 맡긴다 (등록·초대 링크 가입 공용) */
export async function createPasskey<T>(
  t: TFunction,
  send: Fetcher,
  o: {
    optionsUrl: string;
    optionsBody: unknown;
    verifyUrl: string;
    verifyBody: Record<string, unknown>;
    headers?: Record<string, string>;
  },
): Promise<Ceremony<T>> {
  type Start = {
    challengeId: string;
    options: Parameters<typeof startRegistration>[0]['optionsJSON'];
  };
  const start = await postPasskey<Start>(t, send, o.optionsUrl, o.optionsBody, o.headers);
  if (!start.ok) return start;
  let response: Awaited<ReturnType<typeof startRegistration>>;
  try {
    response = await startRegistration({ optionsJSON: start.value.options });
  } catch (err) {
    return { ok: false, error: passkeyDeviceError(t, err) };
  }
  return postPasskey<T>(
    t,
    send,
    o.verifyUrl,
    { ...o.verifyBody, challengeId: start.value.challengeId, response },
    o.headers,
  );
}

/** 이름 칸에 미리 넣을 기기 이름 (예: "Windows · Edge"). 모르는 것은 뺀다 */
export function suggestDeviceName(userAgent: string): string {
  const pick = (table: [RegExp, string][]) => table.find(([re]) => re.test(userAgent))?.[1];
  const os = pick([
    [/iPhone/, 'iPhone'],
    [/iPad/, 'iPad'],
    [/Android/, 'Android'],
    [/Windows/, 'Windows'],
    [/Macintosh|Mac OS X/, 'Mac'],
    [/CrOS/, 'ChromeOS'],
    [/Linux/, 'Linux'],
  ]);
  const browser = pick([
    [/Edg/, 'Edge'],
    [/OPR\//, 'Opera'],
    [/SamsungBrowser/, 'Samsung Internet'],
    [/Firefox|FxiOS/, 'Firefox'],
    [/Chrome|CriOS/, 'Chrome'],
    [/Safari/, 'Safari'],
  ]);
  return [os, browser].filter(Boolean).join(' · ');
}
