import { describe, expect, it } from "vitest";

import { mergeDraft, passkeysLost, sameOidcProvider, samePolicy, type AuthPolicy } from "../src/lib/securityDraft";

// 보안 탭: "내 2단계 인증 등록"을 마친 뒤에도 저장하지 않은 바뀐 값이 남는다 (F5 후속)

const SAVED: AuthPolicy = { passwordLogin: true, passkeyLogin: false, registration: false, requireMfa: false, passkeyRpId: "", passkeyOrigins: [], oidcLogin: false, oidcTrustMfa: false, oidcAllowPrivateHttp: false, oidcDisplayName: "", oidcIssuer: "", oidcDiscoveryUrl: "", oidcClientId: "" };

describe("보안 탭 초안 유지", () => {
  it("고친 칸은 다시 읽어도 그대로", () => {
    const draft: AuthPolicy = { ...SAVED, registration: true, requireMfa: true };
    expect(mergeDraft(SAVED, draft, SAVED)).toEqual(draft);
  });

  it("고치지 않은 칸은 새로 읽은 저장값을 따름", () => {
    const draft: AuthPolicy = { ...SAVED, registration: true };
    const now: AuthPolicy = { ...SAVED, passwordLogin: false };
    expect(mergeDraft(SAVED, draft, now)).toEqual({ ...SAVED, passwordLogin: false, registration: true });
  });

  it("고친 것이 없으면 새 저장값 그대로", () => {
    const now: AuthPolicy = { ...SAVED, passkeyLogin: true, registration: true, requireMfa: true, passkeyRpId: "home.test", passkeyOrigins: ["https://home.test"] };
    expect(mergeDraft(SAVED, SAVED, now)).toEqual(now);
  });

  it("패스키 주소 칸도 고친 것만 남고, 빈 줄·공백만 다른 것은 고친 것으로 보지 않음", () => {
    const now: AuthPolicy = { ...SAVED, passkeyRpId: "home.test", passkeyOrigins: ["https://home.test"] };
    expect(mergeDraft(SAVED, { ...SAVED, passkeyRpId: "x.test" }, now)).toEqual({ ...now, passkeyRpId: "x.test" });
    expect(samePolicy(now, { ...now, passkeyRpId: " home.test", passkeyOrigins: [" https://home.test ", ""] })).toBe(true);
    expect(samePolicy(now, { ...now, passkeyOrigins: [] })).toBe(false);
  });

  it("주소 규칙을 바꾸면 못 쓰게 되는 패스키 수 (원래 못 쓰던 것·localhost는 빼고)", () => {
    const counts = [{ rpId: "home.test", count: 2 }, { rpId: "old.test", count: 5 }, { rpId: "localhost", count: 1 }];
    const home = { rpId: "home.test", origins: [] };
    expect(passkeysLost(counts, home, { rpId: "new.test", origins: [] })).toBe(2);
    expect(passkeysLost(counts, home, { rpId: "", origins: [] })).toBe(0);
    expect(passkeysLost(counts, { rpId: "", origins: [] }, home)).toBe(5);
  });

  it("싱글 사인온 칸: 고친 것만 남고, 표시 이름만 바꾼 것은 같은 공급자", () => {
    const now: AuthPolicy = { ...SAVED, oidcLogin: true, oidcDisplayName: "Google", oidcIssuer: "https://a.test", oidcClientId: "x" };
    expect(mergeDraft(SAVED, { ...SAVED, oidcClientId: "mine" }, now)).toEqual({ ...now, oidcClientId: "mine" });
    expect(samePolicy(now, { ...now, oidcIssuer: "https://a.test " })).toBe(true);
    expect(samePolicy(now, { ...now, oidcTrustMfa: true })).toBe(false);
    expect(samePolicy(now, { ...now, oidcAllowPrivateHttp: true })).toBe(false);
    expect(sameOidcProvider(now, { ...now, oidcDisplayName: "회사" })).toBe(true);
    expect(sameOidcProvider(now, { ...now, oidcClientId: "y" })).toBe(false);
  });
});
