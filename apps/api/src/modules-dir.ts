import fs from 'fs';
import path from 'path';

/**
 * 기능 모듈 폴더 위치.
 *
 * - 빌드본(`node dist/index.js`): 빌드 때 만든 `dist/modules`
 *   (JS로 변환한 backend, module.json, 마이그레이션 — scripts/build-modules.mjs)
 * - 개발(`tsx src/index.ts`): 저장소 루트의 `modules/` 소스
 *
 * 이 파일은 src/ 또는 dist/ 바로 아래에 있어야 한다 (`__dirname` 기준).
 */
export function resolveModulesDir(): string {
  const built = path.join(__dirname, 'modules');
  if (fs.existsSync(built)) return built;
  return path.join(__dirname, '..', '..', '..', 'modules');
}
