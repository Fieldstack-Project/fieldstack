import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, expect, it } from "vitest";

import i18n from "../src/i18n";
import { IntegrationCard, integrationCards } from "../src/views/AdminIntegrationsPanel";
import type { IntegrationStatus } from "../src/views/AdminStatusPanel";

// 외부 API 화면: "MyAnimeList 한국어 제목 (Wikidata)"만 MyAnimeList 카드 안에 있고, "Wikidata 작품 정보"는 자기 카드에서 따로 켜고 끈다.

const api = (id: string, within: string | null = null, over: Partial<IntegrationStatus> = {}): IntegrationStatus => ({
  id, name: id, description: `${id} 설명글`, within, usedBy: "시험", homepage: null, keyMode: "none",
  key: { set: false, hint: null, updatedAt: null, readable: true }, paused: false,
  limit: { count: null, period: "month", isDefault: false }, usage: { periodStart: "2027-01-01", requests: 0, failures: 0, blocked: 0, today: 0 },
  state: "ok", lastError: null, lastSuccessAt: null, canCheck: true, ...over,
});
const korean = (over: Partial<IntegrationStatus> = {}) => api("mal-korean-title", "mal", over);
const switches = (html: string) => [...html.matchAll(/id="use-([^"]+)"/g)].map((m) => m[1]);
const draw = (all: IntegrationStatus[]) =>
  integrationCards(all).map((c) => renderToStaticMarkup(<IntegrationCard item={c.item} inner={c.inner} onChanged={() => {}} />));

beforeAll(async () => {
  await i18n.changeLanguage("ko");
});

it("한국어 제목 스위치는 MyAnimeList 카드 안에, Wikidata 는 자기 카드에", () => {
  const html = draw([api("tmdb"), api("mal"), korean(), api("wikidata"), api("frankfurter")]);
  expect(html.map(switches)).toEqual([["tmdb"], ["mal", "mal-korean-title"], ["wikidata"], ["frankfurter"]]);
});

it("MyAnimeList 가 목록에 없으면 한국어 제목도 카드로 보인다", () => {
  expect(draw([korean()]).map(switches)).toEqual([["mal-korean-title"]]);
});

it("예전에 정해 둔 한도가 있으면 카드 안에서도 바꿀 수 있다", () => {
  const limits = (html: string) => [...html.matchAll(/id="limit-([^"]+)"/g)].map((m) => m[1]);
  expect(draw([api("mal"), korean()]).map(limits)).toEqual([["mal"]]);
  expect(draw([api("mal"), korean({ limit: { count: 5, period: "day", isDefault: false } })]).map(limits)).toEqual([["mal-korean-title", "mal"]]);
});
