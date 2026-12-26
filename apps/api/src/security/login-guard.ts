import type { Response } from 'express';

import {
  hasUsableLoginMethod,
  LAST_LOGIN_METHOD_MESSAGE,
  LAST_LOGIN_METHOD_MESSAGE_EN,
  savedPasskeySite,
  type AuthPolicy,
  type AuthPolicyService,
} from './auth-policy';
import type { PasskeyService } from './passkeys';

// ── 잠김 방지 (결정 #28) ────────────────────────────────────────────
//
// 비밀번호 로그인이 꺼져 있으면, 패스키를 가진 활성 관리자가 한 명은 남아 있어야 한다.
// 보안 탭 저장뿐 아니라 그 수를 줄이는 동작(패스키 지우기, 관리자 끄기·해제·삭제)도 모두 여기를 거친다.
// 확인과 쓰기를 한 번에 하나씩 처리해, 두 관리자가 동시에 지워 둘 다 통과하는 일이 없게 한다.

export interface LoginChange {
  /** 새 보안 설정 */
  policy?: AuthPolicy;
  /** 이 사용자의 패스키를 쓸 수 없게 됨 (끄기·관리자 해제·삭제·패스키 모두 지우기) */
  withoutUserId?: string;
  /** 이 패스키 하나를 지움 */
  withoutPasskeyId?: string;
}

export class LoginGuard {
  private queue: Promise<unknown> = Promise.resolve();

  public constructor(
    private readonly authPolicy: AuthPolicyService,
    private readonly passkeys: PasskeyService,
  ) {}

  /** 이 변경을 하면 로그인할 방법이 하나도 남지 않는지 */
  public async locksOut(change: LoginChange): Promise<boolean> {
    const current = await this.authPolicy.get();
    const policy = change.policy ?? current;
    const after = await this.passkeys.countHolders({
      adminsOnly: true,
      // 새 설정이 패스키 주소(RP ID)를 바꾸면, 바뀐 주소에서 쓸 수 있는 패스키만 센다
      ...(change.policy ? { savedSite: savedPasskeySite(change.policy) } : {}),
      ...(change.withoutUserId ? { exceptUserId: change.withoutUserId } : {}),
      ...(change.withoutPasskeyId ? { exceptPasskeyId: change.withoutPasskeyId } : {}),
    });
    if (hasUsableLoginMethod(policy, { adminsWithPasskey: after })) return false;
    if (change.policy) return true;
    // 이미 방법이 없던 상태(공개 주소가 바뀐 뒤 등)라면 이 변경 탓이 아니다
    const before = await this.passkeys.countHolders({ adminsOnly: true });
    return hasUsableLoginMethod(policy, { adminsWithPasskey: before });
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
