import { describe, expect, it } from 'vitest';

import { AddQueue, type SeriesAdds } from '../frontend/seriesAdds';
import type { InfoCandidate } from '../types/info';

// 시리즈 구성에 여러 작품을 차례로 더하기 (화면 없이)

const cand = (externalId: string, provider: 'tmdb' | 'mal' = 'tmdb'): InfoCandidate => ({
  provider, kind: 'movie', format: 'movie', externalId, title: `작품 ${externalId}`, titleLocal: null, titleLocalFrom: null, originalTitle: null, year: null,
  overview: null, isAnimation: true, poster: null, seasons: null, episodes: null,
});

function setup() {
  const sent: { id: string; done: () => void; fail: (e: Error) => void }[] = [];
  let state: SeriesAdds | null = null;
  const queue = new AddQueue((c) => new Promise<void>((done, fail) => sent.push({ id: c.externalId, done, fail })), (s) => void (state = s));
  return { queue, sent, now: () => ({ pending: [...state!.pending], failed: [...state!.failed].map(([key, f]) => [key, f.title, f.error]) }) };
}
const tick = () => new Promise((r) => setTimeout(r, 0));

describe('시리즈 구성: 여러 작품 차례로 더하기', () => {
  it('누르는 대로 "추가됨"이 되고, 서버에는 누른 순서대로 하나씩', async () => {
    const { queue, sent, now } = setup();
    for (const c of [cand('1'), cand('2'), cand('2', 'mal'), cand('1')]) queue.push(c);
    expect(now().pending).toEqual(['tmdb:movie:1', 'tmdb:movie:2', 'mal:2']); // 같은 것을 두 번 눌러도 하나
    await tick();
    expect(sent.map((s) => s.id)).toEqual(['1']);
    sent[0]!.done();
    await tick();
    expect([sent.length, now().pending]).toEqual([2, ['tmdb:movie:2', 'mal:2']]);
  });

  it('실패하면 그 작품만 되돌리고 나머지는 이어서, 다시 누르면 알림이 사라짐', async () => {
    const { queue, sent, now } = setup();
    queue.push(cand('1'));
    queue.push(cand('2'));
    await tick();
    sent[0]!.fail(new Error('끊김'));
    await tick();
    expect(now()).toEqual({ pending: ['tmdb:movie:2'], failed: [['tmdb:movie:1', '작품 1', '끊김']] });
    sent[1]!.done();
    queue.push(cand('1'));
    expect(now().failed).toEqual([]);
    await tick();
    sent[2]!.fail(new Error('또 끊김'));
    await tick();
    expect(now()).toEqual({ pending: [], failed: [['tmdb:movie:1', '작품 1', '또 끊김']] });
    queue.clearFailed();
    expect(now().failed).toEqual([]);
  });
});
