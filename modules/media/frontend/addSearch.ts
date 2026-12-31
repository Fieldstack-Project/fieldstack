import type { AddSearchResult, InfoCandidate } from "../types/info";
import type { EntryType, MediaWorkSummary, WorkKind } from "../types/index";

// ── 작품 더하기: 적는 동안 찾기 ─────────────────────────────────────────
// 화면(MediaAdd)과 떼어 둔 것 — 언제 어디에 물을지(AddSearch), 고른 후보로 무엇을 채울지(prefillOf).

/** 내 목록은 짧게, 밖은 적기를 멈춘 뒤에 */
export const MINE_WAIT_MS = 200;
export const OUTSIDE_WAIT_MS = 700;
/** 이보다 짧은 검색어는 Enter 를 눌러야 밖에서 찾는다 */
export const OUTSIDE_MIN_LENGTH = 2;

export interface AddSearchState {
  /** 앞뒤 빈칸을 뺀 지금 검색어 */
  query: string;
  /** 내 목록에서 맞는 작품. null 이면 아직 */
  mine: MediaWorkSummary[] | null;
  /** 밖에서 찾은 것. null 이면 아직 (찾지 않았거나 찾는 중) */
  outside: AddSearchResult | null;
  searching: boolean;
  /** 밖에서 찾지 못한 까닭 */
  error: string | null;
}

interface Deps {
  mine: (query: string) => Promise<MediaWorkSummary[]>;
  outside: (query: string, force: boolean) => Promise<AddSearchResult>;
  onChange: (state: AddSearchState) => void;
}

const EMPTY: AddSearchState = { query: "", mine: null, outside: null, searching: false, error: null };

/** 적다가 멈춘 채 두어도 저절로 찾을 만한 검색어인지 — 너무 짧거나 한글을 적는 중('귀ㅁ')이면 아님 */
export function worthSearching(query: string): boolean {
  return [...query.replace(/\s/g, "")].length >= OUTSIDE_MIN_LENGTH && !/[ㄱ-ㅎㅏ-ㅣ]$/.test(query);
}

export class AddSearch {
  private state = EMPTY;
  private mineTimer: ReturnType<typeof setTimeout> | null = null;
  private outsideTimer: ReturnType<typeof setTimeout> | null = null;
  /** 밖으로 보낸 요청은 한 번에 하나 — 그사이 바뀐 검색어는 마지막 것만 이어서 */
  private running = false;
  private waiting: { query: string; force: boolean } | null = null;
  /** 이 창에서 이미 찾은 것 (지웠다 다시 적어도 또 묻지 않게) */
  private readonly found = new Map<string, AddSearchResult>();
  private canSearchOutside = false;
  private closed = false;

  constructor(private readonly deps: Deps) {}

  /** 쓸 수 있는 공급자가 있을 때만 true — 켜지기 전에 적어 둔 것도 이때 찾는다 */
  setOutside(on: boolean): void {
    if (on === this.canSearchOutside) return;
    this.canSearchOutside = on;
    if (on) this.planOutside();
  }

  type(text: string): void {
    const query = text.trim();
    if (query === this.state.query) return;
    this.stopTimers();
    this.waiting = null;
    this.set({ ...EMPTY, query, mine: query === "" ? null : this.state.mine });
    if (query === "") return;
    this.mineTimer = setTimeout(() => void this.askMine(query), MINE_WAIT_MS);
    this.planOutside();
  }

  /** Enter: 기다리지 않고, 짧은 검색어도 */
  submit(): void {
    const { query } = this.state;
    if (query === "") return;
    this.stopTimers();
    void this.askMine(query);
    if (this.canSearchOutside) this.askOutside(query, false);
  }

  /** 내 별칭과 같은 검색어지만 그래도 밖에서 찾기 */
  force(): void {
    if (this.state.query !== "" && this.canSearchOutside) this.askOutside(this.state.query, true);
  }

  close(): void {
    this.closed = true;
    this.waiting = null;
    this.stopTimers();
  }

  private planOutside(): void {
    const { query } = this.state;
    if (!this.canSearchOutside || query === "") return;
    const known = this.found.get(query);
    if (known) this.set({ ...this.state, outside: known });
    else if (worthSearching(query)) this.outsideTimer = setTimeout(() => this.askOutside(query, false), OUTSIDE_WAIT_MS);
  }

  private async askMine(query: string): Promise<void> {
    const mine = await this.deps.mine(query).catch(() => []);
    if (query === this.state.query) this.set({ ...this.state, mine });
  }

  private askOutside(query: string, force: boolean): void {
    if (this.outsideTimer) clearTimeout(this.outsideTimer);
    this.set({ ...this.state, searching: true, error: null });
    if (this.running) this.waiting = { query, force };
    else void this.run({ query, force });
  }

  private async run(first: { query: string; force: boolean }): Promise<void> {
    this.running = true;
    let next: { query: string; force: boolean } | null = first;
    while (next && !this.closed) {
      const { query, force }: { query: string; force: boolean } = next;
      try {
        const outside = await this.deps.outside(query, force);
        // 답하지 못한 공급자가 있으면 다시 찾을 수 있게 기억하지 않는다
        if (outside.problems.length === 0) this.found.set(query, outside);
        if (query === this.state.query) this.set({ ...this.state, outside, searching: false });
      } catch (e) {
        if (query === this.state.query) this.set({ ...this.state, searching: false, error: (e as Error).message });
      }
      next = this.waiting;
      this.waiting = null;
      if (next) this.set({ ...this.state, searching: true });
    }
    this.running = false;
  }

  private stopTimers(): void {
    if (this.mineTimer) clearTimeout(this.mineTimer);
    if (this.outsideTimer) clearTimeout(this.outsideTimer);
    this.mineTimer = this.outsideTimer = null;
  }

  private set(state: AddSearchState): void {
    this.state = state;
    if (!this.closed) this.deps.onChange(state);
  }
}

// ── 고른 후보로 채우기 ───────────────────────────────────────────────

export interface WorkPrefill {
  kind: WorkKind;
  titleKo: string;
  titleJa: string;
  titleEn: string;
  firstType: EntryType;
}

/**
 * 새 작품 창에 미리 적어 둘 것 — 종류와 제목. 제목은 글자를 보고 칸을 고른다. 전체 화수는 방영이 끝난 것만 따로 받아 채운다(fillTotal).
 * 공개일·장르·포스터는 적지 않는다: 저장할 때 연결한 정보로 따로 두고, 그쪽이 보관 기한과 갱신을 지킨다.
 */
export function prefillOf(c: Pick<InfoCandidate, "kind" | "format" | "title" | "titleLocal" | "originalTitle">): WorkPrefill {
  const out: WorkPrefill = { kind: c.kind === "movie" ? "movie" : "series", titleKo: "", titleJa: "", titleEn: "", firstType: "season" };
  for (const title of [c.titleLocal, c.title, c.originalTitle]) {
    if (!title) continue;
    const field = /[가-힣]/.test(title) ? "titleKo" : /[\u3040-\u30ff\u3400-\u9fff]/.test(title) ? "titleJa" : "titleEn";
    out[field] ||= title;
  }
  if (c.kind === "movie") out.firstType = "movie";
  else if (c.format === "ova" || c.format === "special") out.firstType = c.format;
  return out;
}

/** 창이 열린 뒤에 채울 수 있는 칸(전체 화수·한국어 제목). source: 미리 채운 곳의 이름 — 사용자가 고치면 사라진다 */
export interface FilledField {
  text: string;
  source: string | null;
  /** 사용자가 손댄 칸은 늦게 온 값으로 채우지 않는다 */
  touched: boolean;
}

export const EMPTY_FIELD: FilledField = { text: "", source: null, touched: false };

export const editField = (text: string): FilledField => ({ text, source: null, touched: true });

export function fillTotal(field: FilledField, episodes: number, source: string, type: EntryType): FilledField {
  return field.touched || type === "movie" ? field : { text: String(episodes), source, touched: false };
}

/** 늦게 찾은 한국어 제목 — 비어 있고 손대지 않은 칸에만 */
export function fillTitle(field: FilledField, title: string, source: string): FilledField {
  return field.touched || field.text !== "" ? field : { text: title, source, touched: false };
}

/** 첫 항목을 극장판으로 바꾸면 미리 채운 화수는 뺀다 (사용자가 적은 값은 그대로) */
export function totalForType(field: FilledField, type: EntryType): FilledField {
  return type === "movie" && field.source !== null ? EMPTY_FIELD : field;
}
