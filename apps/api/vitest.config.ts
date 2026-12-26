import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // 기능 모듈(modules/*)은 워크스페이스 패키지가 아니므로 백엔드 테스트를 여기서 함께 돌린다.
    include: ["src/**/*.test.ts", "../../modules/*/backend/**/*.test.ts"],
    // 시험이 실제 홈(~/.fieldstack)에 쓰지 않게: 시험 프로세스의 홈을 임시 폴더로 바꾸고, 전후로 확인
    setupFiles: ["src/test-support/vitest-setup.ts"],
    globalSetup: ["src/test-support/global-setup.ts"],
    // 통합 시험의 준비(beforeEach)는 실제 설치를 한다 — 전체를 병렬로 돌리면 10초(기본)를 넘을 때가 있다
    hookTimeout: 30_000,
    // 시험도 마찬가지다 — DB를 새로 만들고 마이그레이션하는 시험은 PC가 바쁘면 5초(기본)를 넘는다
    testTimeout: 30_000,
    coverage: {
      provider: "v8",
      reporter: ["text", "json-summary"],
      include: ["src/loader/**/*.ts", "src/cli/**/*.ts"],
      exclude: ["**/*.test.ts"],
      thresholds: {
        lines: 70,
        functions: 70,
        statements: 70,
      },
    },
  },
});
