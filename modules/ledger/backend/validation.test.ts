import { describe, expect, it } from 'vitest';

import { CreateEntrySchema, UpdateEntrySchema } from './validation.js';

const entry = { amount: 1000, type: 'expense' as const };

describe('거래 날짜', () => {
  it('달력에 있는 날짜만 받는다', () => {
    for (const date of ['2026-04-30', '2028-02-29', '2026-12-31']) expect(CreateEntrySchema.safeParse({ ...entry, date }).success).toBe(true);
    for (const date of ['2026-02-30', '2026-02-29', '2026-13-01', '2026-00-10', '2026-04-00', '26-04-01']) {
      expect(CreateEntrySchema.safeParse({ ...entry, date }).success).toBe(false);
      expect(UpdateEntrySchema.safeParse({ date }).success).toBe(false);
    }
  });
});
