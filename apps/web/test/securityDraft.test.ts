import { describe, expect, it } from "vitest";

import { mergeDraft, type AuthPolicy } from "../src/lib/securityDraft";

// 보안 탭: "내 2단계 인증 등록"을 마친 뒤에도 저장하지 않은 바뀐 값이 남는다 (F5 후속)

const SAVED: AuthPolicy = { passwordLogin: true, passkeyLogin: false, registration: "off", requireMfa: false };

describe("보안 탭 초안 유지", () => {
  it("고친 칸은 다시 읽어도 그대로", () => {
    const draft: AuthPolicy = { ...SAVED, registration: "open", requireMfa: true };
    expect(mergeDraft(SAVED, draft, SAVED)).toEqual(draft);
  });

  it("고치지 않은 칸은 새로 읽은 저장값을 따름", () => {
    const draft: AuthPolicy = { ...SAVED, registration: "whitelist" };
    const now: AuthPolicy = { ...SAVED, passwordLogin: false };
    expect(mergeDraft(SAVED, draft, now)).toEqual({ passwordLogin: false, passkeyLogin: false, registration: "whitelist", requireMfa: false });
  });

  it("고친 것이 없으면 새 저장값 그대로", () => {
    const now: AuthPolicy = { passwordLogin: true, passkeyLogin: true, registration: "open", requireMfa: true };
    expect(mergeDraft(SAVED, SAVED, now)).toEqual(now);
  });
});
