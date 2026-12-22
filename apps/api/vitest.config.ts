import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // 기능 모듈(modules/*)은 워크스페이스 패키지가 아니므로 백엔드 테스트를 여기서 함께 돌린다.
    include: ["src/**/*.test.ts", "../../modules/*/backend/**/*.test.ts"],
    // 시험이 실제 홈(~/.fieldstack)에 쓰지 않게: 시험 프로세스의 홈을 임시 폴더로 바꾸고, 전후로 확인
    setupFiles: ["src/test-support/vitest-setup.ts"],
    globalSetup: ["src/test-support/global-setup.ts"],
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
