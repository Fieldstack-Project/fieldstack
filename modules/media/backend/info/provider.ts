import type { InfoCandidate, InfoKind, InfoLang, InfoProviderId } from '../../types/info.js';
import { MediaError } from '../errors.js';

// ── 작품 정보 공급자 공통 ────────────────────────────────────────────────
//
// 공급자마다 파일 하나(tmdb.ts·mal.ts·wikidata.ts). 부르는 쪽(InfoService)이 services.integrations.call 안에서 쓴다 —
// 키·요청 수·멈춤·한도는 거기서 본다. 오류 메시지에 주소를 넣지 않는다 (키가 주소에 들어가는 공급자가 있음).

const TIMEOUT_MS = 10_000;
const IMAGE_MAX_BYTES = 5 * 1024 * 1024;

export interface IntegrationDef {
  id: string;
  name: string;
  description: string;
  /** 이름 옆 (i)에 보일 자세한 설명 */
  help?: string;
  /** 이 연동의 카드 안에서 켜고 끔 (Core integrations/service.ts 의 within) */
  within?: string;
  usedBy: string;
  homepage?: string;
  keyMode: 'none' | 'optional' | 'required';
  check?: (ctx: { key: string | null }) => Promise<void>;
}

export interface InfoDetails {
  title: string;
  /** 작품 종류를 자세히 알려 주는 공급자만 */
  format?: InfoCandidate['format'];
  originalTitle: string | null;
  overview: string | null;
  releaseDate: string | null;
  seasons: number | null;
  episodes: number | null;
  /** 방영이 끝났다고 공급자가 알려 준, 시즌 하나짜리의 전체 화수 — 더 늘지 않는 값일 때만 */
  finalEpisodes?: number | null;
  genres: string[];
  poster: string | null;
}

export interface InfoProvider {
  id: InfoProviderId;
  /** 오류 문장에 쓰는 이름 */
  name: string;
  integration: IntegrationDef;
  /** 이만큼 지나면 다시 받는다 (null: 다시 받지 않아도 됨) */
  refreshDays: number | null;
  /** 다시 받지 못한 채 이만큼 지나면 내용을 지운다 (null: 기한 없음) */
  keepDays: number | null;
  /** 공급자에서 없어진 작품이면 우리 쪽도 바로 지운다 */
  dropWhenGone: boolean;
  search(key: string, query: string, kind: InfoKind, lang: InfoLang): Promise<InfoCandidate[]>;
  details(key: string, kind: InfoKind, externalId: string, lang: InfoLang): Promise<InfoDetails>;
  /** 포스터 이름이 이 공급자의 모양인지 — 맞는 것만 주소에 넣는다 */
  isPoster(poster: string): boolean;
  posterUrl(poster: string, size: 'small' | 'large'): string;
}

export type Json = Record<string, unknown>;

export const text = (v: unknown, max: number): string | null => (typeof v === 'string' && v.trim() !== '' ? v.trim().slice(0, max) : null);
export const count = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : null);
/** 'YYYY-MM-DD' · 'YYYY-MM' · 'YYYY' */
export const date = (v: unknown): string | null => (typeof v === 'string' && /^\d{4}(-\d{2}(-\d{2})?)?$/.test(v) ? v : null);
export const yearOf = (d: string | null): number | null => (d ? Number(d.slice(0, 4)) : null);
export const record = (v: unknown): Json => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Json) : {});
export const records = (v: unknown): Json[] => (Array.isArray(v) ? v.map(record) : []);

export const badAnswer = (name: string): MediaError => new MediaError(502, 'INFO_UNAVAILABLE', `${name}의 답을 읽지 못했습니다.`);
export const badKey = (name: string): MediaError =>
  new MediaError(502, 'INFO_KEY_INVALID', `${name}가 키를 받아들이지 않았습니다. 관리자가 키를 확인해야 합니다.`);

export async function request(name: string, url: string, headers: Record<string, string> = {}): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch {
    throw new MediaError(502, 'INFO_UNAVAILABLE', `${name}에 연결하지 못했습니다. 잠시 뒤 다시 시도하세요.`);
  }
  if (res.ok) return res;
  if (res.status === 401) throw badKey(name);
  if (res.status === 404) throw new MediaError(404, 'INFO_NOT_FOUND', `${name}에 없는 작품입니다.`);
  if (res.status === 429 || res.status === 403) {
    throw new MediaError(503, 'INFO_RATE_LIMITED', `${name}가 요청을 막았습니다(요청이 많을 때). 잠시 뒤 다시 시도하세요.`);
  }
  // MAL 은 잘못된 클라이언트 ID 도 400 으로 답한다
  if (res.status === 400 && /client.?id/i.test(await res.text().catch(() => ''))) throw badKey(name);
  if (res.status === 400) throw new MediaError(400, 'INFO_BAD_QUERY', `${name}에서 찾을 수 없는 검색어입니다.`);
  throw new MediaError(502, 'INFO_UNAVAILABLE', `${name}가 오류로 답했습니다 (${res.status}).`);
}

export async function requestJson(name: string, url: string, headers: Record<string, string> = {}): Promise<Json> {
  const res = await request(name, url, { accept: 'application/json', ...headers });
  try {
    return record(await res.json());
  } catch {
    throw badAnswer(name);
  }
}

export async function download(name: string, url: string): Promise<Buffer> {
  const res = await request(name, url);
  if (Number(res.headers.get('content-length') ?? 0) > IMAGE_MAX_BYTES) throw badAnswer(name);
  let buf: Buffer;
  try {
    buf = Buffer.from(await res.arrayBuffer());
  } catch {
    throw badAnswer(name);
  }
  if (buf.length > IMAGE_MAX_BYTES) throw badAnswer(name);
  return buf;
}
