import fs from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { createHarness, postComplete, waitFor } from '../test-support/runtime-harness';

// ── 시험 도구가 실제 홈에 쓰지 않는지 (단계 12) ─────────────────────
// 예전 문제: 설치 시험이 시간 초과로 끝나 cleanup()이 설정을 비우고 임시 폴더를 지운 뒤에도
// 설치가 계속 돌다가 getSettings()를 다시 부르면 기본 데이터 폴더(홈/.fieldstack)에 썼다.
// 고친 것: 서버 종료(shutdown)가 진행 중인 설치가 끝날 때까지 기다리고, 시험 프로세스의 홈은 임시 폴더(vitest-setup.ts),
// 실제 홈의 .fieldstack이 새로 생기면 전체 시험 실패(global-setup.ts).

describe('시험 도구 — 진행 중인 설치와 정리', () => {
  it('설치 도중 cleanup()을 불러도 설치가 끝난 뒤에 정리하고, 홈(.fieldstack)에 아무것도 쓰지 않는다', async () => {
    const fakeHome = process.env['FIELDSTACK_TEST_FAKE_HOME'];
    expect(fakeHome).toBeTruthy();
    // 시험 프로세스의 홈은 실제 홈이 아니다
    expect(path.resolve(process.env['USERPROFILE'] ?? '')).toBe(path.resolve(fakeHome!));
    const homeData = path.join(fakeHome!, '.fieldstack');

    const h = await createHarness();
    const steps: string[] = [];
    let entered = false;
    const s = await h.start({
      afterInstallStep: async (step) => {
        steps.push(step);
        entered = true;
        await new Promise((r) => setTimeout(r, 150)); // 느린 설치
      },
    });
    const install = postComplete(s.url).catch(() => null); // 정리하면서 연결이 끊김
    await waitFor(() => entered, 5000);
    const stepsAtCleanup = steps.length;

    await h.cleanup(); // 시간 초과로 끝난 시험이 정리하는 순간을 흉내

    // 정리는 설치가 끝날 때까지 기다렸다 (정리 뒤에 단계가 더 돌지 않음)
    expect(steps.length).toBeGreaterThan(stepsAtCleanup);
    const afterCleanup = steps.length;
    await install;
    await new Promise((r) => setTimeout(r, 500));
    expect(steps.length).toBe(afterCleanup);
    expect(fs.existsSync(h.tmp)).toBe(false);
    expect(fs.existsSync(homeData)).toBe(false);
  }, 30_000);
});
