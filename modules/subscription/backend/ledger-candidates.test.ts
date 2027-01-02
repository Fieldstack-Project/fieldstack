import { describe, expect, it } from 'vitest';

import { readCandidates, type LedgerCandidate } from '../frontend/ledgerCandidates';

// 결제 확인 창의 "기존 거래에 연결": 서버 답은 { available, candidates } (모양은 apps/api 의 payment-flow.test.ts 가 확인)

const entry = (entryId: string, sourceKey: string | null = null): LedgerCandidate => ({
  entryId, date: '2026-12-10', amount: 13900, currency: 'KRW', description: '', sourceKey,
});

describe('연결할 가계부 거래 후보', () => {
  it('답 안의 후보를 보여 주고, 고를 수 있는 것이 하나면 미리 고른다', () => {
    const candidates = [entry('a', 'subscription:x:2026-12-10'), entry('b')];
    expect(readCandidates({ available: true, candidates })).toEqual({ list: candidates, only: 'b' });
  });

  it('둘 이상이면 고르게 두고, 가계부가 꺼져 있으면 비어 있다', () => {
    expect(readCandidates({ available: true, candidates: [entry('a'), entry('b')] }).only).toBeNull();
    expect(readCandidates({ available: false, candidates: [] })).toEqual({ list: [], only: null });
  });
});
