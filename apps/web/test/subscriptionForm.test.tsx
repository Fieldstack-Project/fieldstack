import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, describe, expect, it } from "vitest";

import { SubscriptionForm } from "../../../modules/subscription/frontend/SubscriptionView";
import i18n from "../src/i18n";

// 구독 추가·수정 창은 같은 칸을 쓴다. 수정 창에서는 금액·통화를 바꿔도 저장되지 않으므로 막고 어디서 바꾸는지 알린다.

const form = {
  serviceName: "클라우드", currentAmount: "119000", currency: "KRW" as const, billingCycle: "yearly" as const, billingDay: "10",
  startedAt: "2026-03-10", category: "", url: "", billingTimezone: "",
};

function draw(priceLocked: boolean) {
  const html = renderToStaticMarkup(<SubscriptionForm form={form} onChange={() => {}} error={null} priceLocked={priceLocked} />);
  const amount = /<input[^>]*value="119000"[^>]*>/.exec(html)?.[0] ?? "";
  const currency = (html.match(/<select[^>]*>/g) ?? [])[0] ?? "";
  return { html, locked: [amount, currency].map((tag) => / disabled=""/.test(tag)), count: (html.match(/ disabled=""/g) ?? []).length };
}

describe("구독 창의 금액·통화 칸", () => {
  // 문구는 컴퓨터의 언어를 따라가므로(CI 는 영어) 정해 놓고 본다
  beforeAll(async () => {
    await i18n.changeLanguage("ko");
  });

  it("추가 창에서는 적을 수 있다", () => {
    const { html, locked } = draw(false);
    expect(locked).toEqual([false, false]);
    expect(html).not.toContain("변경 기록에서");
  });

  it("수정 창에서는 두 칸만 막고 변경 기록에서 바꾸라고 알린다", () => {
    const { html, locked, count } = draw(true);
    expect(locked).toEqual([true, true]);
    expect(count).toBe(2);
    expect(html).toContain("변경 기록에서");
  });
});
