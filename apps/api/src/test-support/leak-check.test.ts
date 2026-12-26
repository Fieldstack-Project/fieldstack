import { describe, expect, it } from 'vitest';

import { withoutRandomIds } from './leak-check';

describe('비밀값 찾기 — 우연히 겹치는 값만 가린다', () => {
  it('id·포트 안의 같은 글자는 가리고, 다른 곳에 적힌 PIN은 남긴다', () => {
    const random = 'user:1a482677-4826-4b70-a1d5-34d248268eec http://127.0.0.1:4826/x';
    expect(withoutRandomIds(random)).not.toContain('4826');
    for (const leaked of ['{"detail":"PIN 4826"}', 'pin:4826', 'user:4826', '482600'])
      expect(withoutRandomIds(`${random} ${leaked}`)).toContain('4826');
  });
});
