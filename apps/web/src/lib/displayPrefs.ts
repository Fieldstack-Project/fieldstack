import { useSyncExternalStore } from "react";

// ── 표시 설정 (단계 13) ──────────────────────────────────────────
//
// 개인 설정(언어·시간대·표시 통화)을 화면 어디서나 같은 방식으로 쓰게 하는 작은 저장소.
// 값의 원본은 서버(/core/users/me/settings)이고, 로그인 뒤 App 이 setDisplayPrefs 로 넣는다.
// 모듈 화면(가계부·구독)도 이 파일의 formatDate·formatDateTime·formatMoney·todayString 을 쓴다.
//
// 날짜 규칙
//   - 날짜만 있는 값("2026-12-25" — 거래일·결제일): 시간대를 적용하지 않는다(그날 그대로). 표시 형식만 언어를 따름.
//   - 시각이 있는 값(ISO 시각 — 만든 시각·백업 시각·알림): 설정한 시간대(없으면 이 기기 시간대)로 바꿔 보여 줌.
//   - "오늘"(새 거래 기본 날짜 등): 설정한 시간대 기준.
// 금액 규칙
//   - 통화를 아는 값(구독): 그 통화로 표시 (환산하지 않음).
//   - 통화 없이 저장된 값(가계부): 표시 통화(기본 KRW)로 표시. 숫자를 바꾸지(환산하지) 않는다.

export type Language = "ko" | "en";
export type CurrencyCode = "KRW" | "USD" | "EUR" | "JPY" | "GBP";

export const CURRENCY_CODES: CurrencyCode[] = ["KRW", "USD", "EUR", "JPY", "GBP"];

export interface DisplayPrefs {
  language: Language;
  /** null = 이 기기 시간대 */
  timezone: string | null;
  /** null = KRW */
  currency: CurrencyCode | null;
}

const CACHE_KEY = "fs_display_prefs";

function readCache(): DisplayPrefs {
  const fallback: DisplayPrefs = { language: "ko", timezone: null, currency: null };
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    const lang = localStorage.getItem("fs_language");
    const parsed = raw ? (JSON.parse(raw) as Partial<DisplayPrefs>) : {};
    return {
      language: lang === "en" || lang === "ko" ? lang : fallback.language,
      timezone: typeof parsed.timezone === "string" && isValidTimezone(parsed.timezone) ? parsed.timezone : null,
      currency: CURRENCY_CODES.includes(parsed.currency as CurrencyCode) ? (parsed.currency as CurrencyCode) : null,
    };
  } catch {
    return fallback;
  }
}

let current: DisplayPrefs = readCache();
const listeners = new Set<() => void>();

export function isValidTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function getDisplayPrefs(): DisplayPrefs {
  return current;
}

export function setDisplayPrefs(next: Partial<DisplayPrefs>): void {
  current = { ...current, ...next };
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify({ timezone: current.timezone, currency: current.currency }));
  } catch {
    /* ignore */
  }
  for (const l of listeners) l();
}

/** 로그아웃 때: 이 사람의 시간대·통화 캐시를 지운다 (언어·테마는 로그인 화면에 필요해 남김) */
export function clearDisplayPrefsCache(): void {
  try {
    localStorage.removeItem(CACHE_KEY);
  } catch {
    /* ignore */
  }
  current = { language: current.language, timezone: null, currency: null };
  for (const l of listeners) l();
}

export function subscribeDisplayPrefs(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

export function deviceTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

export function effectiveTimezone(p: DisplayPrefs = current): string {
  return p.timezone ?? deviceTimezone();
}

export function effectiveCurrency(p: DisplayPrefs = current): CurrencyCode {
  return p.currency ?? "KRW";
}

export function localeFor(lang: Language): string {
  return lang === "en" ? "en-US" : "ko-KR";
}

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** 날짜만 있는 값 → 그날 그대로 (시간대 적용 없음). ISO 시각이 오면 설정한 시간대의 날짜 */
export function formatDate(value: string | Date | null | undefined, opts: Intl.DateTimeFormatOptions = {}): string {
  if (value === null || value === undefined || value === "") return "—";
  const p = current;
  const base: Intl.DateTimeFormatOptions = { year: "numeric", month: "2-digit", day: "2-digit", ...opts };
  if (typeof value === "string") {
    const m = DATE_ONLY.exec(value.slice(0, 10));
    if (m && value.length === 10) {
      const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
      return new Intl.DateTimeFormat(localeFor(p.language), { ...base, timeZone: "UTC" }).format(d);
    }
  }
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);
  return new Intl.DateTimeFormat(localeFor(p.language), { ...base, timeZone: effectiveTimezone(p) }).format(d);
}

/** 시각 → 설정한 시간대(없으면 기기)로 날짜+시각 */
export function formatDateTime(value: string | Date | null | undefined, opts: Intl.DateTimeFormatOptions = {}): string {
  if (value === null || value === undefined || value === "") return "—";
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);
  const p = current;
  return new Intl.DateTimeFormat(localeFor(p.language), {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZone: effectiveTimezone(p),
    ...opts,
  }).format(d);
}

/** 설정한 시간대 기준 "오늘" (YYYY-MM-DD) */
export function todayString(now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    timeZone: effectiveTimezone(),
  }).formatToParts(now);
  const get = (t: string) => parts.find((x) => x.type === t)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

/** 설정한 시간대 기준 이번 달 (YYYY-MM) */
export function currentMonthString(now: Date = new Date()): string {
  return todayString(now).slice(0, 7);
}

const ZERO_DECIMAL: CurrencyCode[] = ["KRW", "JPY"];

/**
 * 금액 입력 칸의 한 단위: 원화·엔화는 1, 나머지는 0.01.
 * 브라우저는 min 부터 step 씩 센 값만 받으므로, 0보다 큰 금액만 받는 칸은 min 도 이 값으로 맞출 것
 * (min 0.01 + step 1 이면 1.01, 2.01 …만 맞아 정수 금액을 저장할 수 없다)
 */
export function amountStep(currency: string): "1" | "0.01" {
  return (ZERO_DECIMAL as string[]).includes(currency.toUpperCase()) ? "1" : "0.01";
}

/** 금액 표시. currency 를 주지 않으면 표시 통화. 숫자는 바꾸지 않음 (환산 없음) */
export function formatMoney(amount: number, currency?: string, opts: { sign?: boolean } = {}): string {
  const p = current;
  const code = (currency ?? effectiveCurrency(p)).toUpperCase();
  const zero = (ZERO_DECIMAL as string[]).includes(code);
  let text: string;
  try {
    text = new Intl.NumberFormat(localeFor(p.language), {
      style: "currency",
      currency: code,
      minimumFractionDigits: zero ? 0 : 2,
      maximumFractionDigits: zero ? 0 : 2,
      ...(opts.sign ? { signDisplay: "exceptZero" } : {}),
    }).format(zero ? Math.round(amount) : amount);
  } catch {
    text = `${amount.toLocaleString(localeFor(p.language))} ${code}`;
  }
  return text;
}

/** 숫자만 (언어 형식) */
export function formatNumber(value: number): string {
  return value.toLocaleString(localeFor(current.language));
}

/** React: 표시 설정이 바뀌면 다시 그린다 */
export function useDisplayPrefs(): DisplayPrefs {
  return useSyncExternalStore(subscribeDisplayPrefs, getDisplayPrefs, getDisplayPrefs);
}
