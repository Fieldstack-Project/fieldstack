import { describe, expect, it } from 'vitest';

import { storageCardKey } from '../src/lib/storageCard';

const nas = { id: 'nas-1', name: 'NAS', config: { path: '/mnt/a' }, state: 'unknown', lastCheckedAt: null as string | null };

describe('저장소 카드', () => {
  it('시험해서 상태·확인 시각만 바뀌면 같은 카드라 시험 결과가 남는다', () => {
    expect(storageCardKey({ ...nas, state: 'error', lastCheckedAt: '2027-01-02T00:00:00Z' } as typeof nas)).toBe(storageCardKey(nas));
  });

  it('이름이나 설정을 고치면 새로 채운다', () => {
    expect(storageCardKey({ ...nas, name: '새 이름' })).not.toBe(storageCardKey(nas));
    expect(storageCardKey({ ...nas, config: { path: '/mnt/b' } })).not.toBe(storageCardKey(nas));
  });
});
