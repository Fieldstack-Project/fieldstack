import { describe, expect, it } from 'vitest';

import { inviteUrl, timeLeft } from '../src/lib/inviteLinks';

const NOW = Date.parse('2026-12-26T00:00:00Z');
const after = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();

describe('초대 링크 표시', () => {
  it('남은 기간: 일 → 시간 → 분, 지났으면 0분', () => {
    expect(timeLeft(after(7 * 24 * 60 - 1), NOW)).toEqual({ unit: 'days', n: 7 });
    expect(timeLeft(after(24 * 60), NOW)).toEqual({ unit: 'hours', n: 24 });
    expect(timeLeft(after(89.5), NOW)).toEqual({ unit: 'minutes', n: 90 });
    expect(timeLeft(after(-5), NOW)).toEqual({ unit: 'minutes', n: 0 });
  });

  it('서버가 공개 주소를 알면 그 주소로, 모르면 지금 연 주소로', () => {
    expect(inviteUrl({ url: 'https://fs.test/#invite/abc', token: 'abc' }, 'http://localhost')).toBe(
      'https://fs.test/#invite/abc',
    );
    expect(inviteUrl({ url: null, token: 'abc' }, 'http://localhost:3000')).toBe(
      'http://localhost:3000/#invite/abc',
    );
  });
});
