import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AddSearch, EMPTY_FIELD, MINE_WAIT_MS, OUTSIDE_WAIT_MS, editField, fillTitle, fillTotal, prefillOf, totalForType, worthSearching, type AddSearchState } from '../frontend/addSearch';
import type { MediaWorkSummary } from '../types/index';
import type { AddSearchResult } from '../types/info';

// 작품 더하기: 적는 동안 언제 묻는지, 고른 후보로 무엇을 채우는지 (화면 없이)

const result = (over: Partial<AddSearchResult> = {}): AddSearchResult => ({ candidates: [], problems: [], held: null, ...over });

function setup(outsideOn = true) {
  const mine: string[] = [];
  const sent: { query: string; force: boolean; done: (r: AddSearchResult) => void; fail: (e: Error) => void }[] = [];
  let state: AddSearchState | null = null;
  let changes = 0;
  const search = new AddSearch({
    mine: async (q) => (mine.push(q), [{ id: q }] as unknown as MediaWorkSummary[]),
    outside: (query, force) => new Promise((done, fail) => sent.push({ query, force, done, fail })),
    onChange: (s) => {
      state = s;
      changes += 1;
    },
  });
  if (outsideOn) search.setOutside(true);
  return { search, mine, sent, now: () => state!, changes: () => changes };
}

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());
const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);

describe('작품 더하기: 적는 동안 찾기', () => {
  it('적기를 멈춘 뒤 마지막 검색어만 한 번 — 내 목록 먼저, 밖은 나중에', async () => {
    const { search, mine, sent, now } = setup();
    for (const text of ['노', '노을', '노을 합', '노을 합주', ' 노을 합주부 ']) {
      search.type(text);
      await wait(100);
    }
    expect([mine, sent.length]).toEqual([[], 0]);
    await wait(MINE_WAIT_MS);
    expect(mine).toEqual(['노을 합주부']);
    expect(sent).toHaveLength(0);
    await wait(OUTSIDE_WAIT_MS);
    expect(sent.map((s) => [s.query, s.force])).toEqual([['노을 합주부', false]]);
    expect(now()).toMatchObject({ searching: true, outside: null, mine: [{ id: '노을 합주부' }] });
    sent[0]!.done(result());
    await wait(0);
    expect(now()).toMatchObject({ searching: false, outside: { held: null } });
  });

  it('너무 짧거나 한글을 적는 중이면 저절로는 밖에서 찾지 않고, Enter 는 바로 찾음', async () => {
    expect(['귀', '귀 ', '귀ㅁ', 'K-', '귀멸', '86'].map(worthSearching)).toEqual([false, false, false, true, true, true]);
    const { search, mine, sent } = setup();
    search.type('귀');
    await wait(5000);
    expect([mine, sent.length]).toEqual([['귀'], 0]);
    search.submit();
    expect(sent.map((s) => s.query)).toEqual(['귀']);
  });

  it('밖으로는 한 번에 하나, 그사이 바뀐 것은 마지막 것만 — 늦은 답은 버림', async () => {
    const { search, sent, now } = setup();
    search.type('첫째');
    await wait(OUTSIDE_WAIT_MS);
    for (const text of ['둘째', '셋째']) {
      search.type(text);
      await wait(OUTSIDE_WAIT_MS);
    }
    expect(sent.map((s) => s.query)).toEqual(['첫째']);
    expect(now()).toMatchObject({ query: '셋째', searching: true });
    sent[0]!.done(result({ held: 'alias' }));
    await wait(0);
    expect(sent.map((s) => s.query)).toEqual(['첫째', '셋째']);
    expect(now()).toMatchObject({ outside: null, searching: true }); // 첫째의 답은 보이지 않음
    sent[1]!.done(result());
    await wait(0);
    expect(now()).toMatchObject({ outside: { held: null }, searching: false });
  });

  it('이미 찾은 검색어는 다시 묻지 않음 — 오류·답하지 못한 공급자가 있던 것은 다시', async () => {
    const { search, sent, now } = setup();
    const ask = async (text: string) => {
      search.type(text);
      await wait(OUTSIDE_WAIT_MS);
    };
    await ask('하나');
    sent[0]!.done(result());
    await ask('둘둘');
    sent[1]!.done(result({ problems: [{ provider: 'mal', code: 'X', error: 'x' }] }));
    await ask('셋셋');
    sent[2]!.fail(new Error('끊김'));
    await wait(0);
    expect(now()).toMatchObject({ error: '끊김', searching: false });
    await ask('하나');
    expect([sent.length, now().outside]).toEqual([3, result()]);
    await ask('둘둘');
    sent[3]!.done(result());
    await ask('셋셋');
    expect(sent.map((s) => s.query)).toEqual(['하나', '둘둘', '셋셋', '둘둘', '셋셋']);
  });

  it('별칭이라 멈춘 것은 눌러야 찾고, 밖에서 찾기가 꺼져 있으면 내 목록만', async () => {
    const a = setup();
    a.search.type('귀칼');
    await wait(OUTSIDE_WAIT_MS);
    a.sent[0]!.done(result({ held: 'alias' }));
    await wait(0);
    a.search.force();
    expect(a.sent.map((s) => s.force)).toEqual([false, true]);

    const off = setup(false);
    off.search.type('노을');
    await wait(5000);
    off.search.submit();
    off.search.force();
    expect([off.mine, off.sent.length]).toEqual([['노을', '노을'], 0]);
    // 공급자 상태를 늦게 알아도 적어 둔 것을 찾음
    off.search.setOutside(true);
    await wait(OUTSIDE_WAIT_MS);
    expect(off.sent.map((s) => s.query)).toEqual(['노을']);
  });

  it('지우면 비우고, 닫으면 더 묻지도 알리지도 않음', async () => {
    const { search, mine, sent, now, changes } = setup();
    search.type('노을');
    await wait(OUTSIDE_WAIT_MS);
    search.type('');
    await wait(5000);
    expect(now()).toEqual({ query: '', mine: null, outside: null, searching: false, error: null });
    search.type('다른 것');
    const before = changes();
    search.close();
    sent[0]!.done(result());
    await wait(5000);
    expect([mine, sent.length, changes()]).toEqual([['노을'], 1, before]);
  });
});

describe('고른 후보로 채우기', () => {
  const of = (over: Partial<Parameters<typeof prefillOf>[0]>) => prefillOf({ kind: 'tv', format: 'tv', title: null, titleLocal: null, originalTitle: null, ...over });
  it('제목은 글자를 보고 칸을 고르고, 종류는 첫 항목까지', () => {
    expect(of({ title: '노을 합주부', originalTitle: '夕焼け合奏部' })).toEqual({ kind: 'series', titleKo: '노을 합주부', titleJa: '夕焼け合奏部', titleEn: '', firstType: 'season' });
    expect(of({ title: 'Sunset Ensemble', titleLocal: '노을 합주부', originalTitle: '夕焼け合奏部' })).toMatchObject({ titleKo: '노을 합주부', titleJa: '夕焼け合奏部', titleEn: 'Sunset Ensemble' });
    // 같은 글자가 둘이면 먼저 것(화면 언어) 하나만
    expect(of({ title: '드라마', originalTitle: '드라마 원제' })).toMatchObject({ titleKo: '드라마', titleJa: '', titleEn: '' });
    expect(of({ kind: 'movie', format: 'movie', title: 'リズ' })).toMatchObject({ kind: 'movie', firstType: 'movie', titleJa: 'リズ' });
    expect([of({ format: 'ova' }), of({ format: 'special' }), of({ format: 'ona' }), of({ format: null })].map((p) => [p.kind, p.firstType])).toEqual([
      ['series', 'ova'], ['series', 'special'], ['series', 'season'], ['series', 'season'],
    ]);
  });
});

describe('늦게 찾은 한국어 제목', () => {
  it('비어 있고 손대지 않은 칸에만 채우고, 고치면 출처 표시가 사라짐', () => {
    expect(fillTitle(EMPTY_FIELD, '노을 합주부', 'Wikidata')).toMatchObject({ text: '노을 합주부', source: 'Wikidata' });
    expect(fillTitle(editField('내 제목'), '노을 합주부', 'Wikidata').text).toBe('내 제목');
    expect(fillTitle(editField(''), '노을 합주부', 'Wikidata').text).toBe('');
    expect(fillTitle({ ...EMPTY_FIELD, text: '미리 채운 제목' }, '노을 합주부', 'Wikidata').text).toBe('미리 채운 제목');
  });
});

describe('전체 화수 미리 채우기', () => {
  it('채우면 어디서 왔는지 보이고, 고치거나 지우면 표시가 사라짐', () => {
    const filled = fillTotal(EMPTY_FIELD, 12, 'TMDB', 'season');
    expect(filled).toMatchObject({ text: '12', source: 'TMDB' });
    expect([editField('13'), editField('')].map((f) => [f.text, f.source])).toEqual([['13', null], ['', null]]);
  });
  it('값이 늦게 와도 사용자가 손댄 칸은 그대로 (지운 것도)', () => {
    expect(fillTotal(editField('5'), 12, 'TMDB', 'season').text).toBe('5');
    expect(fillTotal(editField(''), 12, 'TMDB', 'season').text).toBe('');
  });
  it('극장판은 채우지 않고, 극장판으로 바꾸면 채운 것만 뺌', () => {
    expect(fillTotal(EMPTY_FIELD, 12, 'TMDB', 'movie')).toEqual(EMPTY_FIELD);
    const filled = fillTotal(EMPTY_FIELD, 12, 'TMDB', 'season');
    expect([totalForType(filled, 'movie').text, totalForType(filled, 'ova').text, totalForType(editField('3'), 'movie').text]).toEqual(['', '12', '3']);
  });
});
