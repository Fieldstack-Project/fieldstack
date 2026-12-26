import type { Response } from 'express';

import {
  hasUsableLoginMethod,
  LAST_LOGIN_METHOD_MESSAGE,
  LAST_LOGIN_METHOD_MESSAGE_EN,
  savedPasskeySite,
  type AuthPolicy,
  type AuthPolicyService,
  type LoginFacts,
} from './auth-policy';
import type { OidcService } from './oidc';
import type { PasskeyService } from './passkeys';

// ── 잠김 방지 (결정 #28) ────────────────────────────────────────────
//
// 비밀번호 로그인이 꺼져 있으면, 패스키를 가졌거나 싱글 사인온을 연결한 활성 관리자가 한 명은 남아 있어야 한다.
// 보안 탭 저장뿐 아니라 그 수를 줄이는 동작(패스키 지우기, 연결 해제, 관리자 끄기·해제·삭제)도 모두 여기를 거친다.
// 싱글 사인온은 공급자 설정(시크릿 포함)이 바뀌면 다시 한 번 로그인에 성공할 때까지 세지 않는다 (oidc.ts "확인된 설정").
// 확인과 쓰기를 한 번에 하나씩 처리해, 두 관리자가 동시에 지워 둘 다 통과하는 일이 없게 한다.

export interface LoginChange {
  /** 새 보안 설정 */
  policy?: AuthPolicy;
  /** 새 보안 설정과 함께 싱글 사인온 클라이언트 시크릿도 바꿈 */
  oidcSecretChanged?: boolean;
  /** 이 사용자가 관리자로 로그인할 수 없게 됨 (끄기·관리자 해제·삭제) */
  withoutUserId?: string;
  /** 이 사용자의 패스키를 모두 지움 */
  withoutPasskeysOf?: string;
  /** 이 패스키 하나를 지움 */
  withoutPasskeyId?: string;
  /** 이 사용자의 싱글 사인온 연결을 지움 */
  withoutOidcOf?: string;
}

export class LoginGuard {
  private queue: Promise<unknown> = Promise.resolve();

  public constructor(
    private readonly authPolicy: AuthPolicyService,
    private readonly passkeys: PasskeyService,
    private readonly oidc: OidcService,
  ) {}

  /** 이 변경을 하면 로그인할 방법이 하나도 남지 않는지 */
  public async locksOut(change: LoginChange): Promise<boolean> {
    const current = await this.authPolicy.get();
    const policy = change.policy ?? current;
    const withoutPasskeysOf = change.withoutUserId ?? change.withoutPasskeysOf;
    const adminsWithPasskey = await this.passkeys.countHolders({
      adminsOnly: true,
      // 새 설정이 패스키 주소(RP ID)를 바꾸면, 바뀐 주소에서 쓸 수 있는 패스키만 센다
      ...(change.policy ? { savedSite: savedPasskeySite(change.policy) } : {}),
      ...(withoutPasskeysOf ? { exceptUserId: withoutPasskeysOf } : {}),
      ...(change.withoutPasskeyId ? { exceptPasskeyId: change.withoutPasskeyId } : {}),
    });
    const adminsWithOidc = await this.oidc.countUsableAdmins(policy, {
      exceptUserId: change.withoutUserId ?? change.withoutOidcOf,
      secretChanged: change.oidcSecretChanged,
    });
    if (hasUsableLoginMethod(policy, { adminsWithPasskey, adminsWithOidc })) return false;
    if (change.policy) return true;
    // 이미 방법이 없던 상태(공개 주소가 바뀐 뒤 등)라면 이 변경 탓이 아니다
    return hasUsableLoginMethod(policy, await this.facts(policy));
  }

  /** 지금 패스키·싱글 사인온으로 들어올 수 있는 관리자 수 */
  public async facts(policy: AuthPolicy): Promise<LoginFacts> {
    return {
      adminsWithPasskey: await this.passkeys.countHolders({ adminsOnly: true }),
      adminsWithOidc: await this.oidc.countUsableAdmins(policy),
    };
  }

  /** 확인하고 괜찮으면 write()를 한다. 막히면 false (아무것도 바꾸지 않음) */
  public async apply(change: LoginChange, write: () => Promise<void>): Promise<boolean> {
    const run = this.queue.then(async () => {
      if (await this.locksOut(change)) return false;
      await write();
      return true;
    });
    this.queue = run.catch(() => undefined);
    return run;
  }
}

export function sendLastLoginMethod(res: Response): void {
  res.status(400).json({
    success: false,
    code: 'LAST_LOGIN_METHOD',
    error: LAST_LOGIN_METHOD_MESSAGE,
    errorEn: LAST_LOGIN_METHOD_MESSAGE_EN,
  });
}
