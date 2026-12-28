// ── 볼 수 있는 곳에서 서비스로 가는 링크 ─────────────────────────────────────
//
// TMDB 는 작품으로 바로 가는 주소를 주지 않는다. 그래서 차례대로:
//   1) 사용자가 이 작품에 저장한 그 서비스의 주소 (direct)
//   2) 그 서비스의 검색 화면 — 작품 제목을 넣은 주소 (search)
//   3) 검색 주소를 확인하지 못한 서비스는 첫 화면 (home)
//   4) 표에 없는 서비스는 TMDB 의 볼 수 있는 곳 페이지 (tmdb)
// 여기서는 주소를 만들기만 한다 — 제목은 사용자가 누를 때 그 서비스로 간다.

type Lang = 'ko' | 'ja';

export interface OttService {
  key: string;
  name: string;
  /** TMDB 의 provider_id (공개 자료로 확인한 것만). 나머지는 names 로 알아본다 */
  ids: number[];
  /** TMDB 의 provider_name */
  names: RegExp;
  /** 저장한 링크가 이 서비스의 것인지 */
  domains: string[];
  /** 도메인을 다른 것(책 가게 등)과 함께 쓰면 영상 쪽 주소만 — 서버 이름 + 경로 */
  path?: RegExp;
  /** 검색에 넣을 제목의 언어 — 없으면 보고 있는 나라를 따른다 */
  lang?: Lang;
  home: string;
  /** 검색 주소 (제목은 뒤에 붙임), 확인하지 못했으면 null */
  search: string | null;
  /** 나라마다 검색 주소가 다른 서비스 */
  searchIn?: Record<string, string>;
}

/** 앞에 있는 것이 먼저 — "○○ Amazon Channel" 은 프라임 비디오 안에서 본다 */
export const OTT_SERVICES: OttService[] = [
  {
    key: 'prime',
    name: 'Prime Video',
    ids: [9, 119],
    names: /amazon|prime video|아마존|프라임 비디오/i,
    domains: ['primevideo.com', 'amazon.co.jp', 'amazon.com'],
    path: /primevideo\.com\/|\/gp\/video\//i,
    home: 'https://www.primevideo.com/',
    search: 'https://www.primevideo.com/search/ref=atv_nb_sr?phrase=',
    searchIn: { JP: 'https://www.amazon.co.jp/s?i=instant-video&k=' },
  },
  { key: 'appletv', name: 'Apple TV', ids: [2, 350], names: /apple tv/i, domains: ['tv.apple.com'], home: 'https://tv.apple.com/', search: 'https://tv.apple.com/search?term=' },
  { key: 'netflix', name: 'Netflix', ids: [8, 175, 1796], names: /netflix|넷플릭스/i, domains: ['netflix.com'], home: 'https://www.netflix.com/', search: 'https://www.netflix.com/search?q=' },
  { key: 'disney', name: 'Disney+', ids: [337], names: /disney|디즈니/i, domains: ['disneyplus.com'], home: 'https://www.disneyplus.com/', search: null },
  { key: 'crunchyroll', name: 'Crunchyroll', ids: [283], names: /crunchyroll/i, domains: ['crunchyroll.com'], home: 'https://www.crunchyroll.com/', search: 'https://www.crunchyroll.com/search?q=' },
  { key: 'googleplay', name: 'Google Play', ids: [3], names: /google play/i, domains: ['play.google.com'], home: 'https://play.google.com/store/movies', search: 'https://play.google.com/store/search?c=movies&q=' },
  { key: 'tving', name: 'TVING', ids: [], names: /tving|티빙/i, domains: ['tving.com'], lang: 'ko', home: 'https://www.tving.com/', search: 'https://www.tving.com/search?keyword=' },
  { key: 'wavve', name: 'wavve', ids: [356], names: /wavve|웨이브/i, domains: ['wavve.com'], lang: 'ko', home: 'https://www.wavve.com/', search: 'https://www.wavve.com/search?searchWord=' },
  { key: 'watcha', name: 'Watcha', ids: [97], names: /watcha|왓챠/i, domains: ['watcha.com'], lang: 'ko', home: 'https://watcha.com/', search: 'https://watcha.com/search?query=' },
  { key: 'coupang', name: 'Coupang Play', ids: [], names: /coupang|쿠팡/i, domains: ['coupangplay.com'], lang: 'ko', home: 'https://www.coupangplay.com/', search: 'https://www.coupangplay.com/query?src=page_search&keyword=' },
  { key: 'laftel', name: '라프텔', ids: [], names: /laftel|라프텔/i, domains: ['laftel.net'], lang: 'ko', home: 'https://laftel.net/', search: 'https://laftel.net/search?keyword=' },
  { key: 'unext', name: 'U-NEXT', ids: [84], names: /u-?next/i, domains: ['video.unext.jp', 'unext.jp'], lang: 'ja', home: 'https://video.unext.jp/', search: 'https://video.unext.jp/freeword?query=' },
  { key: 'danime', name: 'dアニメストア', ids: [], names: /d\s?anime\s?store|dアニメストア/i, domains: ['animestore.docomo.ne.jp'], lang: 'ja', home: 'https://animestore.docomo.ne.jp/animestore/tp_pc', search: 'https://animestore.docomo.ne.jp/animestore/sch_pc?vodTypeList=svod_tvod&searchKey=' },
  { key: 'abema', name: 'ABEMA', ids: [], names: /abema/i, domains: ['abema.tv'], lang: 'ja', home: 'https://abema.tv/', search: 'https://abema.tv/search?q=' },
  { key: 'hulujp', name: 'Hulu', ids: [], names: /hulu/i, domains: ['hulu.jp'], lang: 'ja', home: 'https://www.hulu.jp/', search: 'https://www.hulu.jp/search?q=' },
  { key: 'fod', name: 'FOD', ids: [], names: /^fod\b/i, domains: ['fod.fujitv.co.jp'], lang: 'ja', home: 'https://fod.fujitv.co.jp/', search: null },
  { key: 'lemino', name: 'Lemino', ids: [], names: /lemino/i, domains: ['lemino.docomo.ne.jp'], lang: 'ja', home: 'https://lemino.docomo.ne.jp/', search: 'https://lemino.docomo.ne.jp/search/word/' },
  { key: 'dmmtv', name: 'DMM TV', ids: [], names: /dmm/i, domains: ['tv.dmm.com'], lang: 'ja', home: 'https://tv.dmm.com/vod/', search: null },
  { key: 'bandai', name: 'バンダイチャンネル', ids: [], names: /bandai|バンダイ/i, domains: ['b-ch.com'], lang: 'ja', home: 'https://www.b-ch.com/', search: 'https://www.b-ch.com/search/text/?search_txt=' },
];

/** 일본에만 있는 서비스와 이름이 같은 다른 나라 서비스 (미국 Hulu) */
const ONLY_IN: Record<string, string> = { hulujp: 'JP' };

export function ottOfService(service: { id: number; name: string }, region: string): OttService | null {
  const found =
    OTT_SERVICES.find((s) => s.key === 'prime' && /amazon channel/i.test(service.name)) ??
    OTT_SERVICES.find((s) => s.ids.includes(service.id)) ??
    OTT_SERVICES.find((s) => s.names.test(service.name));
  return found && (ONLY_IN[found.key] ?? region) === region ? found : null;
}

/** 저장한 주소가 어느 서비스의 작품 페이지인지 (첫 화면·모르는 사이트면 null) */
export function ottOfUrl(url: string): OttService | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (!/^https?:$/.test(u.protocol) || u.pathname === '/') return null;
  const host = u.hostname.toLowerCase();
  // pedia.watcha.com(평가 사이트)·help.netflix.com 처럼 보는 곳이 아닌 곳은 뺀다
  if (/^(pedia|help|support|about|blog)\./.test(host)) return null;
  return OTT_SERVICES.find((s) => s.domains.some((d) => host === d || host.endsWith(`.${d}`)) && (s.path?.test(host + u.pathname) ?? true)) ?? null;
}

export interface SavedLink {
  id: string;
  entryId: string | null;
  linkType: string;
  label: string | null;
  url: string;
}

/** 이 서비스로 저장한 링크 — 작품 전체의 것이 먼저. 표에 없는 서비스는 이름이 같은 시청 링크 */
export function savedLinkOf<T extends SavedLink>(links: T[], ott: OttService | null, name: string): T | null {
  const mine = links.filter((l) => (ott ? ottOfUrl(l.url)?.key === ott.key : l.linkType === 'ott' && l.label === name));
  return mine.find((l) => l.entryId === null) ?? mine[0] ?? null;
}

export interface WorkTitles {
  ko: string | null;
  ja: string | null;
  en: string | null;
}

/** 한국 서비스는 한국어, 일본 서비스는 일본어(원제) 제목. 없으면 있는 것으로 */
function titleFor(titles: WorkTitles, lang: Lang | 'en'): string | null {
  const order = { ko: [titles.ko, titles.ja, titles.en], ja: [titles.ja, titles.en, titles.ko], en: [titles.en, titles.ja, titles.ko] }[lang];
  return order.find((x) => x !== null) ?? null;
}

export type LinkHow = 'direct' | 'search' | 'home' | 'tmdb';

export function linkTo(
  service: { id: number; name: string },
  region: string,
  links: SavedLink[],
  titles: WorkTitles,
  tmdbPage: string | null,
): { url: string; how: LinkHow } | null {
  const ott = ottOfService(service, region);
  const saved = savedLinkOf(links, ott, service.name);
  if (saved) return { url: saved.url, how: 'direct' };
  if (ott) {
    const search = ott.searchIn?.[region] ?? ott.search;
    const title = titleFor(titles, ott.lang ?? (region === 'KR' ? 'ko' : region === 'JP' ? 'ja' : 'en'));
    return search && title ? { url: search + encodeURIComponent(title), how: 'search' } : { url: ott.home, how: 'home' };
  }
  return tmdbPage ? { url: tmdbPage, how: 'tmdb' } : null;
}
