import { describe, expect, it } from 'vitest';

import { dDay, yearlyDate } from '../frontend/dateText.js';

describe('결제일 글자', () => {
  it('지난 결제일은 D--1 이 아니라 D+1', () => {
    expect([3, 0, -1, -12].map(dDay)).toEqual(['D-3', 'D-0', 'D+1', 'D+12']);
  });

  it('연 결제는 다음 결제일의 달과 구독의 결제일', () => {
    expect(yearlyDate('2027-03-10', 10)).toBe('2024-03-10');
    expect(yearlyDate('2027-02-28', 29)).toBe('2024-02-29');
    expect(yearlyDate('2027-04-30', 31)).toBe('2024-04-30');
  });
});
