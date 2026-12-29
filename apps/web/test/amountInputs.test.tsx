import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";

import { EntryModal } from "../../../modules/ledger/frontend/LedgerView";
import { amountStep, setDisplayPrefs } from "../src/lib/displayPrefs";

// ── 금액 입력 칸이 그 통화의 금액을 받는지 (거래 입력 창을 실제로 그려서 확인) ─────
// 브라우저는 form 을 낼 때 min 부터 step 씩 센 값만 받는다. 예전에는 원화·엔화 칸이 min 0.01 + step 1 이라
// 1,360원을 저장할 수 없었다. 이 칸을 거치지 않는 API 시험으로는 잡히지 않는다.

afterEach(() => {
  setDisplayPrefs({ language: "ko", timezone: null, currency: null });
});

/** 거래 수정 창을 그려서 그 칸의 속성을 읽는다 */
function inputOf(id: string, entry: { amount: number; currency: string; settledAmount?: number; settledCurrency?: string }) {
  const html = renderToStaticMarkup(
    <EntryModal
      editing={{
        id: "e1", userId: "u1", date: "2026-12-29", type: "expense", description: "시험",
        categoryId: null, categoryName: null, paymentMethodId: null, paymentMethodName: null,
        notes: null, tags: [], receiptPath: null, sourceKey: null, importKey: null,
        settledAmount: null, settledCurrency: null, createdAt: "", updatedAt: "", ...entry,
      }}
      categories={[]}
      paymentMethods={[]}
      onClose={() => {}}
      onSaved={async () => {}}
    />,
  );
  const tag = new RegExp(`<input[^>]*\\bid="${id}"[^>]*>`).exec(html)?.[0];
  if (!tag) throw new Error(`${id} 칸이 없음`);
  const attr = (name: string) => new RegExp(`\\b${name}="([^"]*)"`).exec(tag)?.[1] ?? "";
  return { min: attr("min"), step: attr("step"), value: attr("value") };
}

/** HTML 규칙(rangeUnderflow·stepMismatch)대로 브라우저가 이 값을 받는지. 소수 오차가 없게 1/1000 단위 정수로 센다 */
function accepts({ min, step }: { min: string; step: string }, value: string): boolean {
  const c = (s: string) => Math.round(Number(s) * 1000);
  return c(value) >= c(min) && (c(value) - c(min)) % c(step) === 0;
}

describe("거래 입력 창의 금액 칸", () => {
  it.each([
    ["KRW", 1360, ["1", "1360", "1000000"], ["0", "1359.01", "1360.5"]],
    ["JPY", 980, ["1", "980"], ["0", "980.01"]],
    ["USD", 12.34, ["0.01", "12", "12.34"], ["0", "12.345"]],
  ])("%s 금액을 받는다", (currency, amount, ok, bad) => {
    const input = inputOf("entry-amount", { amount, currency });
    expect(input.value).toBe(String(amount));
    expect(ok.filter((v) => !accepts(input, v))).toEqual([]);
    expect(bad.filter((v) => accepts(input, v))).toEqual([]);
  });

  it.each([
    ["KRW", "USD", 12.34, 17000, "17000"],
    ["USD", "KRW", 17000, 12.34, "12.34"],
  ])("표시 통화 %s: 실제 청구 금액 칸도 표시 통화 단위로 받는다", (display, currency, amount, settledAmount, value) => {
    setDisplayPrefs({ currency: display as "KRW" | "USD" });
    const input = inputOf("entry-settled", { amount, currency, settledAmount, settledCurrency: display });
    expect(input.value).toBe(value);
    expect(accepts(input, value)).toBe(true);
  });

  it("원화·엔화는 1, 나머지는 0.01 단위", () => {
    expect(["KRW", "JPY", "USD", "EUR", "GBP"].map(amountStep)).toEqual(["1", "1", "0.01", "0.01", "0.01"]);
  });
});
