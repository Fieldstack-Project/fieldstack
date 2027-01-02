import { describe, expect, it } from 'vitest';

import { restoreStep } from '../src/lib/restoreWait';

const ok = { type: 'restore', status: 'ok', error: null };
const failed = { type: 'restore', status: 'failed', error: { message: '자동 백업이 실패했습니다.', hint: '공간을 비우세요.' } };
const preBackup = { type: 'backup', status: 'ok', error: null };

describe('복원이 끝났는지', () => {
  it('복원 전 자동 백업을 하는 동안과 앱이 멈춘 동안은 기다린다', () => {
    expect(restoreStep(200, { running: { kind: 'restore', step: 'pre-backup' }, history: [] })).toEqual({ state: 'waiting' });
    expect(restoreStep(503, undefined)).toEqual({ state: 'waiting' });
  });

  it('끝났거나 로그인이 풀렸으면 끝', () => {
    expect(restoreStep(200, { running: null, history: [ok, preBackup] })).toEqual({ state: 'done' });
    expect(restoreStep(401, undefined)).toEqual({ state: 'done' });
  });

  it('실패했으면 까닭을 알려 준다', () => {
    expect(restoreStep(200, { running: null, history: [preBackup, failed, ok] })).toEqual({
      state: 'failed',
      error: '자동 백업이 실패했습니다. 공간을 비우세요.',
    });
  });
});
