import crypto from 'node:crypto';

import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';
import type { Request } from 'express';
import { z } from 'zod';

import type { DbProvider, PasskeyAddressIssue, PasskeySite } from '@fieldstack/core' with {
  'resolution-mode': 'import',
};

import { log } from '../middleware/logger';

// ── 패스키 (WebAuthn, 5부 F5 ②, 결정 #28) ─────────────────────────────
//
// 서명 확인은 @simplewebauthn/server가 한다. 여기서는 주소(RP ID)·챌린지·저장만 맡는다.
//
//   - 주소: 규칙은 core의 passkey-address.ts 한 곳. 보안 탭에 적은 값, 없으면 서버 설정(APP_URL·ALLOWED_ORIGINS)이 먼저이고 (둘 다 localhost는 됨),
//     아무것도 없으면 지금 연 주소(브라우저가 보낸 Origin)를 쓰되 요청 Host와 이름이 같아야 한다.
//     RP ID는 관리자가 따로 적지 않으면 호스트 이름 전체다 (상위 도메인으로 넓히지 않음 — 옆 하위 도메인이 끼어들지 못하게).
//     상위 도메인을 적었을 때도 허용된 오리진에 적은 주소에서만 된다.
//     패스키마다 등록한 RP ID를 저장해, 다른 주소에서 만든 요청에는 쓰지 않는다.
//   - 사용자 확인(지문·얼굴·기기 PIN)을 꼭 요구한다. 그래서 패스키 하나가 "가진 것 + 아는 것/몸" 두 가지가 되고,
//     패스키 로그인은 2단계 인증을 거친 것으로 본다.
//   - 챌린지는 한 번만, 5분. 서버 메모리에만 둔다 (다시 켜면 다시 누르면 됨 — DB·백업에 남지 않음).
//   - 서명 횟수가 저장한 값보다 늘지 않았으면 복제를 의심해 거절한다 (라이브러리가 확인. 늘 0을 주는 인증기는 해당 없음).

/** WebAuthn 권장(사용자 확인을 요구할 때 5~10분)의 가장 짧은 값 */
export const PASSKEY_CHALLENGE_TTL_MS = 5 * 60_000;
const MAX_CHALLENGES = 10_000;
export const MAX_PASSKEYS_PER_USER = 20;

/**
 * 받는 공개키 방식: EdDSA, ES256, RS256.
 * 라이브러리 기본값은 Node 버전에 따라 새 방식(ML-DSA)이 더해져, 백업을 다른 Node의 서버에 복원하면
 * 확인하지 못하는 패스키가 생길 수 있어 고정한다.
 */
const ALGORITHMS = [-8, -7, -257];

export type PasskeyPurpose = 'register' | 'login' | 'confirm' | 'signup';

/** 초대 링크로 패스키 가입할 때 챌린지에 묶어 두는 값 — 확인할 때 화면이 바꿔 보낼 수 없다 */
export interface PasskeySignup {
  inviteId: string;
  /** 아직 없는 계정의 id (패스키에 먼저 새겨 두고, 확인되면 이 id로 계정을 만든다) */
  userId: string;
  email: string;
  displayName: string;
}

interface ChallengeRecord {
  challenge: string;
  purpose: PasskeyPurpose;
  rpId: string;
  origin: string;
  /** 로그인한 채로 만든 챌린지면 그 사용자·세션에서만 쓸 수 있다 */
  userId: string | null;
  sessionId: string | null;
  /** 'signup'일 때만 */
  signup?: PasskeySignup;
  expiresAt: number;
}

export class PasskeyChallengeStore {
  private readonly items = new Map<string, ChallengeRecord>();

  public constructor(private readonly now: () => number = () => Date.now()) {}

  public issue(record: Omit<ChallengeRecord, 'expiresAt'>): string {
    const now = this.now();
    // 넣은 순서 = 끝나는 순서. 끝난 것과 넘치는 것을 앞에서부터 지운다
    for (const [id, r] of this.items) {
      if (r.expiresAt > now && this.items.size < MAX_CHALLENGES) break;
      this.items.delete(id);
    }
    const id = crypto.randomUUID();
    this.items.set(id, { ...record, expiresAt: now + PASSKEY_CHALLENGE_TTL_MS });
    return id;
  }

  /** 주소 규칙을 바꾸면 앞서 만든 챌린지는 버린다 (예전 RP ID로 마저 등록·로그인하지 못하게) */
  public clear(): void {
    this.items.clear();
  }

  /** 꺼내면 지워진다 — 확인에 실패해도 다시 쓸 수 없다 */
  public take(
    id: string,
    purpose: PasskeyPurpose,
    session: { userId: string; sessionId: string } | null,
  ): ChallengeRecord | null {
    const record = this.items.get(id);
    if (!record) return null;
    this.items.delete(id);
    if (record.expiresAt <= this.now() || record.purpose !== purpose) return null;
    if (
      record.userId !== (session?.userId ?? null) ||
      record.sessionId !== (session?.sessionId ?? null)
    )
      return null;
    return record;
  }
}

// ── 화면이 보낸 응답의 모양 ────────────────────────────────────────

const Base64Url = z
  .string()
  .min(1)
  .max(20_000)
  .regex(/^[A-Za-z0-9_-]+$/);

export const AuthenticationResponseSchema = z.object({
  id: Base64Url,
  rawId: Base64Url,
  type: z.literal('public-key'),
  clientExtensionResults: z.looseObject({}).default({}),
  response: z.object({
    clientDataJSON: Base64Url,
    authenticatorData: Base64Url,
    signature: Base64Url,
    userHandle: Base64Url.nullish().transform((v) => v ?? undefined),
  }),
});
export type AuthenticationResponseInput = z.infer<typeof AuthenticationResponseSchema>;

export const RegistrationResponseSchema = z.object({
  id: Base64Url,
  rawId: Base64Url,
  type: z.literal('public-key'),
  clientExtensionResults: z.looseObject({}).default({}),
  response: z.object({
    clientDataJSON: Base64Url,
    attestationObject: Base64Url,
    transports: z.array(z.string().max(32)).max(10).optional(),
  }),
});
export type RegistrationResponseInput = z.infer<typeof RegistrationResponseSchema>;

export const PasskeyNameSchema = z.string().trim().min(1).max(60);

// ── 결과 ─────────────────────────────────────────────────────

export interface PasskeyInfo {
  id: string;
  name: string;
  rpId: string;
  /** 계정으로 동기화되는 패스키인지 (iCloud 키체인·Google 비밀번호 관리자 등) */
  synced: boolean;
  createdAt: string;
  lastUsedAt: string | null;
}

/** host_mismatch: 프록시가 Host를 바꿔 어느 주소로 열었는지 서버가 확인할 수 없음 */
export type RequestAddress =
  | { ok: true; rpId: string; origin: string }
  | { ok: false; issue: PasskeyAddressIssue | 'host_mismatch' };

export type AssertionFailure = 'expired' | 'unknown' | 'cloned' | 'invalid';
export type AssertionResult =
  | { ok: true; userId: string; passkeyId: string; name: string }
  | { ok: false; reason: AssertionFailure; userId: string | null };

export type RegisterFailure = 'expired' | 'invalid' | 'exists';
export type RegisterResult =
  { ok: true; passkey: PasskeyInfo } | { ok: false; reason: RegisterFailure };
/** save: 계정을 만든 뒤 같은 트랜잭션에서 부른다 */
export type SignupResult =
  | { ok: true; signup: PasskeySignup; save: (tx: DbProvider, name: string) => Promise<PasskeyInfo> }
  | { ok: false; reason: RegisterFailure };

type PasskeyRow = {
  id: string;
  user_id: string;
  credential_id: string;
  public_key: string;
  counter: string | number;
  transports: string;
  name: string;
  rp_id: string;
  device_type: string;
  created_at: string;
  last_used_at: string | null;
};

const COLUMNS =
  'id, user_id, credential_id, public_key, counter, transports, name, rp_id, device_type, created_at, last_used_at';

function toInfo(row: PasskeyRow): PasskeyInfo {
  return {
    id: row.id,
    name: row.name,
    rpId: row.rp_id,
    synced: row.device_type === 'multiDevice',
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
  };
}

function readTransports(raw: string): string[] {
  try {
    const value: unknown = JSON.parse(raw);
    return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

function userHandleOf(userId: string): string {
  return Buffer.from(userId, 'utf8').toString('base64url');
}

export interface PasskeyServiceOptions {
  /** 보안 탭의 오리진을 비웠을 때 쓸 주소: APP_URL·ALLOWED_ORIGINS (core passkeyDefaultOrigins) */
  defaultOrigins: string[];
  /** 보안 탭에 저장한 주소 */
  savedSite: () => Promise<PasskeySite>;
  /** 기기의 패스키 창에 보이는 이름 */
  rpName: string;
  now?: () => number;
}

export class PasskeyService {
  private readonly challenges: PasskeyChallengeStore;

  public constructor(
    private readonly db: DbProvider,
    private readonly opts: PasskeyServiceOptions,
  ) {
    this.challenges = new PasskeyChallengeStore(opts.now);
  }

  public get defaultOrigins(): string[] {
    return this.opts.defaultOrigins;
  }

  // ── 주소 ───────────────────────────────────────────────────

  /** 지금 규칙: 보안 탭 값, 비어 있으면 서버 설정의 주소. saved를 주면 그 값으로 저장했을 때의 규칙 */
  public async site(saved?: PasskeySite): Promise<PasskeySite> {
    const { resolvePasskeySite } = await import('@fieldstack/core');
    return resolvePasskeySite(saved ?? (await this.opts.savedSite()), this.opts.defaultOrigins);
  }

  public forgetChallenges(): void {
    this.challenges.clear();
  }

  /** 브라우저가 연 주소(Origin)가 패스키를 쓸 수 있는 주소인지. 챌린지를 만들 때마다 확인한다 */
  public async requestAddress(req: Request): Promise<RequestAddress> {
    const { checkPasskeyAddress, isLocalhostName } = await import('@fieldstack/core');
    const site = await this.site();
    const address = checkPasskeyAddress(req.get('origin') ?? '', site);
    if (!address.ok || site.origins.includes(address.origin)) return address;
    // 정해 둔 오리진이 아니면 요청 Host와 이름이 같아야 한다 (프록시 뒤면 믿는 프록시의 X-Forwarded-Host)
    const host = hostnameOf(req.host);
    if (host === address.rpId) return address;
    // 서버 컴퓨터에서 연 localhost: 개발 서버의 프록시가 Host를 127.0.0.1로 바꿔도 같은 컴퓨터다
    const sameMachine = isLocalhostName(address.rpId) && (host === '127.0.0.1' || host === '[::1]');
    return sameMachine ? address : { ok: false, issue: 'host_mismatch' };
  }

  public async originAddress(origin: string) {
    const { checkPasskeyAddress } = await import('@fieldstack/core');
    return checkPasskeyAddress(origin, await this.site());
  }

  // ── 조회 ───────────────────────────────────────────────────

  public async list(userId: string): Promise<PasskeyInfo[]> {
    return (await this.rows(userId)).map(toInfo);
  }

  /** 이 주소에서 쓸 수 있는 패스키가 있는지 */
  public async hasForRpId(userId: string, rpId: string): Promise<boolean> {
    return (await this.rows(userId)).some((r) => r.rp_id === rpId);
  }

  /** 로그인에 쓸 수 있는 패스키가 있는지 (정해 둔 주소가 바뀌어 못 쓰게 된 것은 빼고) */
  public async hasUsable(userId: string): Promise<boolean> {
    return (await this.usableHosts(userId)).length > 0;
  }

  /** 쓸 수 있는 패스키를 등록한 주소(호스트 이름)들 */
  public async usableHosts(userId: string): Promise<string[]> {
    const { passkeyRpIdUsable } = await import('@fieldstack/core');
    const site = await this.site();
    const hosts = (await this.rows(userId)).map((r) => r.rp_id);
    return [...new Set(hosts)].filter((rpId) => passkeyRpIdUsable(rpId, site));
  }

  public async countHolders(opts: Parameters<PasskeyService['holderIds']>[0]): Promise<number> {
    return (await this.holderIds(opts)).length;
  }

  /**
   * 쓸 수 있는 패스키가 있는 활성 사용자들 (관리자만/전체). except로 뺀 상태, savedSite로 바꾼 상태를 미리 세어 본다.
   */
  public async holderIds(opts: {
    adminsOnly: boolean;
    exceptUserId?: string;
    exceptPasskeyId?: string;
    savedSite?: PasskeySite;
  }): Promise<string[]> {
    const { passkeyRpIdUsable } = await import('@fieldstack/core');
    const site = await this.site(opts.savedSite);
    const rows = await this.db.query<{ id: string; user_id: string; rp_id: string }>(
      `SELECT p.id, p.user_id, p.rp_id FROM passkeys p JOIN users u ON u.id = p.user_id
       WHERE u.is_active = TRUE${opts.adminsOnly ? ' AND u.is_admin = TRUE' : ''}`,
    );
    const holders = rows.filter(
      (r) =>
        passkeyRpIdUsable(r.rp_id, site) &&
        r.user_id !== opts.exceptUserId &&
        r.id !== opts.exceptPasskeyId,
    );
    return [...new Set(holders.map((r) => r.user_id))];
  }

  /** 등록된 패스키 수를 RP ID마다 (주소를 바꾸면 몇 개를 못 쓰게 되는지 보안 탭이 미리 알리려고) */
  public async countByRpId(): Promise<{ rpId: string; count: number }[]> {
    const rows = await this.db.query<{ rp_id: string; n: string | number }>(
      'SELECT rp_id, COUNT(*) AS n FROM passkeys GROUP BY rp_id ORDER BY rp_id',
    );
    return rows.map((r) => ({ rpId: r.rp_id, count: Number(r.n) }));
  }

  private rows(userId: string): Promise<PasskeyRow[]> {
    return this.db.query<PasskeyRow>(
      `SELECT ${COLUMNS} FROM passkeys WHERE user_id = $1 ORDER BY created_at`,
      [userId],
    );
  }

  // ── 등록 ───────────────────────────────────────────────────

  public async registrationOptions(
    user: { userId: string; sessionId: string; email: string },
    address: { rpId: string; origin: string },
  ) {
    const options = await this.creationOptions(
      { ...user, displayName: user.email },
      address,
      await this.rows(user.userId),
    );
    const challengeId = this.challenges.issue({
      challenge: options.challenge,
      purpose: 'register',
      rpId: address.rpId,
      origin: address.origin,
      userId: user.userId,
      sessionId: user.sessionId,
    });
    return { challengeId, options };
  }

  /** 초대 링크로 가입: 계정이 아직 없으므로 id를 먼저 정해 챌린지에 묶어 둔다 */
  public async signupOptions(
    who: Omit<PasskeySignup, 'userId'>,
    address: { rpId: string; origin: string },
  ) {
    const signup: PasskeySignup = { ...who, userId: crypto.randomUUID() };
    const options = await this.creationOptions(signup, address, []);
    const challengeId = this.challenges.issue({
      challenge: options.challenge,
      purpose: 'signup',
      rpId: address.rpId,
      origin: address.origin,
      userId: null,
      sessionId: null,
      signup,
    });
    return { challengeId, options };
  }

  private creationOptions(
    user: { userId: string; email: string; displayName: string },
    address: { rpId: string },
    existing: PasskeyRow[],
  ) {
    return generateRegistrationOptions({
      rpName: this.opts.rpName,
      rpID: address.rpId,
      userName: user.email,
      userDisplayName: user.displayName,
      userID: new TextEncoder().encode(user.userId),
      timeout: PASSKEY_CHALLENGE_TTL_MS,
      attestationType: 'none',
      // 같은 기기에 두 번 등록하면 먼저 것이 덮여 못 쓰게 되므로 브라우저가 막게 한다
      excludeCredentials: existing
        .filter((r) => r.rp_id === address.rpId)
        .map((r) => ({ id: r.credential_id, transports: readTransports(r.transports) })),
      // 이메일 없이 고를 수 있는 패스키(discoverable) + 사용자 확인
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      supportedAlgorithmIDs: ALGORITHMS,
    });
  }

  public async register(
    user: { userId: string; sessionId: string },
    input: { challengeId: string; response: RegistrationResponseInput; name: string },
  ): Promise<RegisterResult> {
    const record = this.challenges.take(input.challengeId, 'register', user);
    if (!record) return { ok: false, reason: 'expired' };
    const checked = await this.verifyCreation(record, input.response);
    if (!checked.ok) return checked;
    return { ok: true, passkey: await checked.save(this.db, user.userId, input.name) };
  }

  /** 초대 링크로 가입할 때 만든 패스키를 확인한다. 저장은 계정을 만든 뒤 save로 */
  public async verifySignup(input: {
    challengeId: string;
    response: RegistrationResponseInput;
  }): Promise<SignupResult> {
    const record = this.challenges.take(input.challengeId, 'signup', null);
    if (!record?.signup) return { ok: false, reason: 'expired' };
    const { signup } = record;
    const checked = await this.verifyCreation(record, input.response);
    if (!checked.ok) return checked;
    return { ok: true, signup, save: (tx, name) => checked.save(tx, signup.userId, name) };
  }

  /** 기기가 만든 패스키의 서명·주소·사용자 확인을 보고, 표에 넣는 함수를 돌려준다 */
  private async verifyCreation(
    record: ChallengeRecord,
    response: RegistrationResponseInput,
  ): Promise<
    | { ok: true; save: (db: DbProvider, userId: string, name: string) => Promise<PasskeyInfo> }
    | { ok: false; reason: 'invalid' | 'exists' }
  > {
    let verified: Awaited<ReturnType<typeof verifyRegistrationResponse>>;
    try {
      verified = await verifyRegistrationResponse({
        response: response as Parameters<typeof verifyRegistrationResponse>[0]['response'],
        expectedChallenge: record.challenge,
        expectedOrigin: record.origin,
        expectedRPID: record.rpId,
        requireUserVerification: true,
        supportedAlgorithmIDs: ALGORITHMS,
      });
    } catch (err) {
      log.warn('auth', 'passkey registration rejected', { reason: (err as Error).message });
      return { ok: false, reason: 'invalid' };
    }
    if (!verified.verified) return { ok: false, reason: 'invalid' };

    const { credential, credentialDeviceType, credentialBackedUp } = verified.registrationInfo;
    const taken = await this.db.query('SELECT id FROM passkeys WHERE credential_id = $1', [
      credential.id,
    ]);
    if (taken.length > 0) return { ok: false, reason: 'exists' };
    const save = async (db: DbProvider, userId: string, name: string) => {
      const [row] = await db.query<PasskeyRow>(
        `INSERT INTO passkeys (user_id, credential_id, public_key, counter, transports, name, rp_id, device_type, backed_up)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         RETURNING ${COLUMNS}`,
        [
          userId,
          credential.id,
          Buffer.from(credential.publicKey).toString('base64url'),
          credential.counter,
          JSON.stringify(response.response.transports ?? []),
          name,
          record.rpId,
          credentialDeviceType,
          credentialBackedUp,
        ],
      );
      return toInfo(row!);
    };
    return { ok: true, save };
  }

  // ── 로그인·본인 확인 ─────────────────────────────────────────

  /**
   * session이 없으면 로그인: 허용 목록을 비워 기기가 가진 패스키 가운데 고르게 한다 (이메일 없이).
   * session이 있으면 본인 확인: 그 사용자의 패스키만.
   */
  public async authenticationOptions(
    address: { rpId: string; origin: string },
    session: { userId: string; sessionId: string } | null,
  ) {
    const own = session
      ? (await this.rows(session.userId)).filter((r) => r.rp_id === address.rpId)
      : [];
    const options = await generateAuthenticationOptions({
      rpID: address.rpId,
      timeout: PASSKEY_CHALLENGE_TTL_MS,
      userVerification: 'required',
      allowCredentials: own.map((r) => ({
        id: r.credential_id,
        transports: readTransports(r.transports),
      })),
    });
    const challengeId = this.challenges.issue({
      challenge: options.challenge,
      purpose: session ? 'confirm' : 'login',
      rpId: address.rpId,
      origin: address.origin,
      userId: session?.userId ?? null,
      sessionId: session?.sessionId ?? null,
    });
    return { challengeId, options };
  }

  public async verifyAssertion(
    input: { challengeId: string; response: AuthenticationResponseInput },
    session: { userId: string; sessionId: string } | null,
  ): Promise<AssertionResult> {
    const record = this.challenges.take(input.challengeId, session ? 'confirm' : 'login', session);
    if (!record) return { ok: false, reason: 'expired', userId: null };

    const [row] = await this.db.query<PasskeyRow>(
      `SELECT ${COLUMNS} FROM passkeys WHERE credential_id = $1`,
      [input.response.id],
    );
    if (!row || row.rp_id !== record.rpId || (session && row.user_id !== session.userId)) {
      return { ok: false, reason: 'unknown', userId: null };
    }
    // 이메일 없이 고른 패스키는 누구 것인지(userHandle)도 서버 기록과 같아야 한다
    const { userHandle } = input.response.response;
    if (userHandle === undefined ? !session : userHandle !== userHandleOf(row.user_id)) {
      return { ok: false, reason: 'invalid', userId: row.user_id };
    }

    try {
      const { verified, authenticationInfo } = await verifyAuthenticationResponse({
        response: input.response as Parameters<typeof verifyAuthenticationResponse>[0]['response'],
        expectedChallenge: record.challenge,
        expectedOrigin: record.origin,
        expectedRPID: record.rpId,
        credential: {
          id: row.credential_id,
          publicKey: new Uint8Array(Buffer.from(row.public_key, 'base64url')),
          counter: Number(row.counter),
        },
        requireUserVerification: true,
      });
      if (!verified) return { ok: false, reason: 'invalid', userId: row.user_id };
      await this.db.query(
        'UPDATE passkeys SET counter = $1, backed_up = $2, last_used_at = NOW() WHERE id = $3',
        [authenticationInfo.newCounter, authenticationInfo.credentialBackedUp, row.id],
      );
      return { ok: true, userId: row.user_id, passkeyId: row.id, name: row.name };
    } catch (err) {
      const message = (err as Error).message;
      log.warn('auth', 'passkey assertion rejected', { reason: message });
      // 라이브러리는 서명 횟수가 늘지 않으면 이 문구의 오류를 던진다
      const cloned = message.startsWith('Response counter value');
      return { ok: false, reason: cloned ? 'cloned' : 'invalid', userId: row.user_id };
    }
  }

  // ── 이름 바꾸기·지우기 ────────────────────────────────────────

  public async find(userId: string, passkeyId: string): Promise<PasskeyInfo | null> {
    const row = (await this.rows(userId)).find((r) => r.id === passkeyId);
    return row ? toInfo(row) : null;
  }

  public async rename(userId: string, passkeyId: string, name: string): Promise<void> {
    await this.db.query('UPDATE passkeys SET name = $1 WHERE id = $2 AND user_id = $3', [
      name,
      passkeyId,
      userId,
    ]);
  }

  public async remove(userId: string, passkeyId: string): Promise<void> {
    await this.db.query('DELETE FROM passkeys WHERE id = $1 AND user_id = $2', [passkeyId, userId]);
  }

  public async removeAll(userId: string): Promise<number> {
    const count = (await this.rows(userId)).length;
    await this.db.query('DELETE FROM passkeys WHERE user_id = $1', [userId]);
    return count;
  }
}

function hostnameOf(host: string | undefined): string | null {
  try {
    return host ? new URL(`http://${host}`).hostname : null;
  } catch {
    return null;
  }
}
