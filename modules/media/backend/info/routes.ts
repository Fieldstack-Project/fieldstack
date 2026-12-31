import { Router } from 'express';
import { z } from 'zod';

import { INFO_KINDS, INFO_LANGS, INFO_PROVIDERS, MAX_WATCH_REGIONS } from '../../types/info.js';
import { handle, idOf, notFound, parseBody, uid } from '../http.js';
import { ID_PATTERN } from '../validation.js';
import type { InfoService } from './service.js';

const lang = z.enum(INFO_LANGS).default('ko');
const searchSchema = z.object({ query: z.string().trim().min(1).max(200), kinds: z.array(z.enum(INFO_KINDS)).min(1).max(2), lang });
/** force: 내 별칭과 같은 검색어여도 밖에서 찾는다 */
const addSearchSchema = z.object({ query: z.string().trim().min(1).max(200), lang, force: z.boolean().default(false) });
const suggestSchema = z.object({ workIds: z.array(z.string().regex(ID_PATTERN)).min(1).max(10), lang });
const linkSchema = z
  .object({ provider: z.enum(INFO_PROVIDERS), kind: z.enum(INFO_KINDS), externalId: z.string(), lang })
  .refine((v) => (v.provider === 'wikidata' ? /^Q[1-9]\d{0,11}$/ : /^[1-9]\d{0,9}$/).test(v.externalId), { message: '잘못된 번호', path: ['externalId'] });
const regionsSchema = z.object({
  regions: z
    .array(z.string().regex(/^[A-Z]{2}$/))
    .min(1)
    .max(MAX_WATCH_REGIONS)
    .transform((list) => [...new Set(list)]),
});
const addSchema = z.object({ provider: z.enum(['tmdb', 'mal']), kind: z.enum(INFO_KINDS), externalId: z.string().regex(/^[1-9]\d{0,9}$/) });
/** itemId 가 null 이면 짝을 푼다 */
const pairSchema = z.object({ entryId: z.string().regex(ID_PATTERN), itemId: z.string().regex(ID_PATTERN).nullable() });
const thumbSchema = z.object({ provider: z.enum(INFO_PROVIDERS), poster: z.string().max(200) });

/** /api/media 바로 아래에 붙는다 (로그인 확인은 앞에서) */
export function createInfoRouter(info: InfoService): Router {
  const router = Router();

  router.get('/info/status', handle('정보 찾기', async (_req, res) => {
    res.json({ success: true, data: await info.states() });
  }));
  // 제목이 주소·접속 기록에 남지 않게 POST
  router.post('/info/search', handle('정보 찾기', async (req, res) => {
    const body = parseBody(searchSchema, req, res);
    if (!body) return;
    res.json({ success: true, data: await info.search(body.query, [...new Set(body.kinds)], body.lang) });
  }));
  // 작품 더하기 — 적는 동안 부른다
  router.post('/info/search-new', handle('작품 찾기', async (req, res) => {
    const body = parseBody(addSearchSchema, req, res);
    if (!body) return;
    res.json({ success: true, data: await info.searchToAdd(uid(req), body.query, body.lang, body.force) });
  }));
  // 고른 후보의 전체 화수 (방영이 끝난 것만)
  router.post('/info/final-episodes', handle('작품 찾기', async (req, res) => {
    const body = parseBody(linkSchema, req, res);
    if (!body) return;
    res.json({ success: true, data: { episodes: await info.finalEpisodes(body) } });
  }));
  // 고른 MyAnimeList 후보의 한국어 제목
  router.post('/info/korean-title', handle('작품 찾기', async (req, res) => {
    const body = parseBody(linkSchema, req, res);
    if (!body) return;
    res.json({ success: true, data: { titleLocal: await info.koreanTitleOf(body) } });
  }));
  router.post('/info/suggest', handle('정보 찾기', async (req, res) => {
    const body = parseBody(suggestSchema, req, res);
    if (!body) return;
    res.json({ success: true, data: await info.suggest(uid(req), [...new Set(body.workIds)], body.lang) });
  }));
  router.get('/info/thumb', handle('포스터를 열지 못했습니다', async (req, res) => {
    const q = thumbSchema.safeParse(req.query);
    if (!q.success) return notFound(res, '포스터가 없습니다.');
    const p = await info.thumb(q.data.provider, q.data.poster);
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Cache-Control', 'private, no-store');
    res.type(p.mime).send(p.data);
  }));

  // 볼 수 있는 곳을 받을 나라 (사용자마다)
  router.get('/info/watch-regions', handle('볼 수 있는 곳', async (req, res) => {
    res.json({ success: true, data: { regions: await info.watchRegions(uid(req)) } });
  }));
  router.put('/info/watch-regions', handle('볼 수 있는 곳', async (req, res) => {
    const body = parseBody(regionsSchema, req, res);
    if (!body) return;
    res.json({ success: true, data: { regions: await info.setWatchRegions(uid(req), body.regions) } });
  }));

  router.get('/info/logo/:id', handle('로고를 열지 못했습니다', async (req, res) => {
    const id = z.coerce.number().int().positive().max(2_147_483_647).safeParse(req.params['id']);
    if (!id.success) return notFound(res, '로고가 없습니다.');
    const logo = await info.logos.read(id.data);
    res.set('X-Content-Type-Options', 'nosniff');
    res.type(logo.mime).send(logo.data);
  }));

  router.put('/works/:id/info', handle('작품 정보', async (req, res) => {
    const id = idOf(req);
    const body = parseBody(linkSchema, req, res);
    if (!body) return;
    const w = id ? await info.link(uid(req), id, body) : null;
    if (!w) return notFound(res, '작품을 찾을 수 없습니다.');
    res.json({ success: true, data: w });
  }));
  router.post('/works/:id/info/refresh', handle('작품 정보', async (req, res) => {
    const id = idOf(req);
    const w = id ? await info.refresh(uid(req), id) : null;
    if (!w) return notFound(res, '연결한 정보가 없습니다.');
    res.json({ success: true, data: w });
  }));
  // 이 애니의 원작 후보 (Wikidata) — 도서에 채워 넣을 것을 고르는 데 씀
  router.get('/works/:id/origins', handle('원작 찾기', async (req, res) => {
    const id = idOf(req);
    const list = id ? await info.origins(uid(req), id) : null;
    if (!list) {
      res.status(404).json({ success: false, code: 'INFO_NOT_LINKED', error: '먼저 이 애니에 작품 정보를 연결하세요.' });
      return;
    }
    res.json({ success: true, data: list });
  }));

  // ── 시리즈 구성: GET 은 받아 둔 것, POST 는 공급자에서 새로 ──
  router.get('/works/:id/series', handle('시리즈 구성', async (req, res) => {
    const id = idOf(req);
    const s = id ? await info.series.get(uid(req), id) : null;
    if (!s) return notFound(res, '연결한 정보가 없습니다.');
    res.json({ success: true, data: s });
  }));
  router.post('/works/:id/series', handle('시리즈 구성', async (req, res) => {
    const id = idOf(req);
    const s = id ? await info.series.fetch(uid(req), id) : null;
    if (!s) return notFound(res, '연결한 정보가 없습니다.');
    res.json({ success: true, data: s });
  }));
  // 저절로 찾지 못한 작품을 더하고 빼기
  router.post('/works/:id/series/added', handle('작품 더하기', async (req, res) => {
    const id = idOf(req);
    const body = parseBody(addSchema, req, res);
    if (!body) return;
    const s = id ? await info.series.add(uid(req), id, body) : null;
    if (!s) return notFound(res, '연결한 정보가 없습니다.');
    res.status(201).json({ success: true, data: s });
  }));
  router.delete('/works/:id/series/added/:itemId', handle('작품 빼기', async (req, res) => {
    const id = idOf(req);
    const s = id ? await info.series.removeAdded(uid(req), id, String(req.params['itemId'])) : null;
    if (!s) return notFound(res, '더한 작품이 아닙니다.');
    res.json({ success: true, data: s });
  }));
  // 시청 항목과 잇기·풀기
  router.put('/works/:id/series/pair', handle('기록 연결', async (req, res) => {
    const id = idOf(req);
    const body = parseBody(pairSchema, req, res);
    if (!body) return;
    const s = id ? await info.series.pair(uid(req), id, body.entryId, body.itemId) : null;
    if (!s) return notFound(res, '항목이나 작품을 찾을 수 없습니다.');
    res.json({ success: true, data: s });
  }));
  router.get('/works/:id/series/:itemId/poster', handle('포스터를 열지 못했습니다', async (req, res) => {
    const id = idOf(req);
    const itemId = String(req.params['itemId']);
    if (!id || !ID_PATTERN.test(itemId)) return notFound(res, '포스터가 없습니다.');
    const p = await info.series.poster(uid(req), id, itemId);
    res.set('X-Content-Type-Options', 'nosniff');
    res.type(p.mime).send(p.data);
  }));

  router.delete('/works/:id/info', handle('작품 정보', async (req, res) => {
    const id = idOf(req);
    if (!id || !(await info.unlink(uid(req), id))) return notFound(res, '연결한 정보가 없습니다.');
    res.json({ success: true });
  }));

  return router;
}
