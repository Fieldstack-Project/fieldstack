import type { MediaWorkDetail } from "./api";

import { ottOfUrl } from "../types/ott";

// ── 작품 상세의 넓은 화면 배치 ─────────────────────────────────────────────
//
// 왼쪽: 머리(포스터·제목)와 시청 기록, 오른쪽: 볼 수 있는 곳과 작품 정보. 그 밑에 시리즈 구성이 전체 폭으로 온다.
// 두 칸의 높이가 다르면 시리즈 구성 위에 빈 자리가 생기므로, 짧은 칸을 도서·소장·링크로 채운다.
// 높이는 내용의 수로 어림한다(px, 실제 화면에서 잰 값) — 그때그때 재면 회차를 펴고 접을 때마다 칸이 옮겨 다닌다.

export type SideSection = "books" | "owned" | "links";

export interface DetailLayout {
  /** 정보에 연결하지 않아 오른쪽에 둘 것이 적음 — 머리는 전체 폭, 그 밑에 [시청·후기 | 나머지] */
  plain: boolean;
  /** 시청 기록이 많아 전체 폭으로 따로 놓을지 */
  wideWatch: boolean;
  left: SideSection[];
  right: SideSection[];
  /** 시리즈 구성 밑, 후기 옆 */
  below: SideSection[];
}

type LayoutWork = Pick<MediaWorkDetail, "entries" | "info" | "books" | "owned" | "links" | "memo">;

const SIDE = ["books", "owned", "links"] as const;

/** 이보다 많으면 한 칸에 쌓지 않고 전체 폭에 여러 줄로 */
const MAX_STACKED_ENTRIES = 5;

/** 다 채우고도 이보다 많이 남으면 시청 기록을 전체 폭으로 */
const MAX_BLANK = 140;

/** 구역 사이 */
const GAP = 20;
/** 구역 제목 줄 */
const TITLE = 32;
/** 나라 칸 둘이 나란히 들어가는 칸 너비 — media.css 의 .media-ott-regions (20rem 둘) */
const TWO_REGIONS = 650;

const rows = (count: number, height: number): number => TITLE + (count > 0 ? count * height : GAP);
const lines = (text: string | null | undefined, width: number): number => Math.ceil(((text?.length ?? 0) * 13) / width);

/** 볼 수 있는 곳의 높이 (TMDB 에 연결한 작품만 나옴) */
function watchHeight(work: LayoutWork, column: number): number {
  const regions = work.info?.watch?.regions ?? [];
  const across = column >= TWO_REGIONS && regions.length > 1 ? 2 : 1;
  const perRow = Math.max(1, Math.floor((column / across - 83) / 123));
  const boxes = regions.map((r) => {
    const serviceRows = [r.flatrate, r.rent, r.buy].reduce((sum, list) => sum + Math.ceil(list.length / perRow), 0);
    return serviceRows > 0 ? 82 + serviceRows * 42 : 90;
  });
  if (work.links.some((l) => ottOfUrl(l.url) !== null)) boxes.push(92);
  let height = 0;
  for (let i = 0; i < boxes.length; i += across) height += Math.max(...boxes.slice(i, i + across)) + 10;
  return TITLE + height + GAP;
}

/** @param column 한 칸의 너비(px) */
export function detailLayout(work: LayoutWork, column: number): DetailLayout {
  const crowded = work.entries.length > MAX_STACKED_ENTRIES;
  if (!work.info || work.info.expired) return { plain: true, wideWatch: crowded, left: [], right: [...SIDE], below: [] };
  const stacked = fill(work, column, crowded);
  if (crowded || stacked.blank <= MAX_BLANK || work.entries.length < 2) return stacked.layout;
  const wide = fill(work, column, true);
  return wide.blank < stacked.blank ? wide.layout : stacked.layout;
}

/** 짧은 칸부터 채우고 남는 빈 자리(blank)를 어림한다 */
function fill(work: LayoutWork, column: number, wideWatch: boolean): { layout: DetailLayout; blank: number } {
  const { info } = work;
  let left = 357 + lines(work.memo, column - 240) * 20 + (wideWatch ? 0 : GAP + rows(work.entries.length, 143));
  let right = (info?.provider === "tmdb" ? watchHeight(work, column) + GAP : 0) + 217 + lines(info?.overview, column) * 20;
  const heights: Record<SideSection, number> = {
    books: GAP + rows(work.books.length, 77),
    owned: GAP + rows(work.owned.length, 45),
    links: GAP + rows(work.links.length, 45),
  };
  const layout: DetailLayout = { plain: false, wideWatch, left: [], right: [], below: [] };
  for (const name of SIDE) {
    const gap = Math.abs(left - right);
    // 넣어도 차이가 줄지 않으면 아래로
    if (Math.abs(gap - heights[name]) >= gap) layout.below.push(name);
    else if (left < right) {
      layout.left.push(name);
      left += heights[name];
    } else {
      layout.right.push(name);
      right += heights[name];
    }
  }
  return { layout, blank: Math.abs(left - right) };
}
