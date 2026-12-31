import fs from 'node:fs';
import path from 'node:path';

import semver from 'semver';

// ── 앱 버전과 버전 비교 ────────────────────────────────────────
//
// 버전의 원본은 저장소 루트 package.json이고 `pnpm version:set`이 모든 패키지에 똑같이 옮긴다(scripts/version.js).
// 배포본(Docker 이미지·리눅스 묶음)에는 루트가 없어서, 실행 중에는 늘 api 패키지의 package.json을 읽는다.
//
// 버전을 비교하거나 범위를 확인할 때는 글자로 비교하지 말고 이 파일의 함수만 쓸 것.

export function readAppVersion(): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf-8')) as { version?: string };
    return pkg.version ?? '0.0.0';
  } catch {
    return process.env['npm_package_version'] ?? '0.0.0';
  }
}

/**
 * SemVer 순서로 비교: a가 앞이면 -1, 같으면 0, 뒤면 1 (alpha < beta < rc < 정식).
 * 버전 모양이 아니면 null — 예전 백업처럼 밖에서 온 값도 넣을 수 있다.
 */
export function compareVersions(a: string, b: string): -1 | 0 | 1 | null {
  if (!semver.valid(a) || !semver.valid(b)) return null;
  return semver.compare(a, b);
}

/**
 * 버전이 범위에 드는지 (모듈의 engines.fieldstack 등). 잘못된 버전·범위면 false.
 * npm과 같은 규칙이라 꼬리표 버전은 범위가 "같은 번호의 꼬리표"를 적었을 때만 든다:
 * `>=0.3.0`에는 0.3.0-beta.1도 0.4.0-beta.1도 안 들고, `>=0.3.0-beta.1`에는 0.3.0-beta.2는 들지만 0.4.0-beta.1은 안 든다.
 */
export function satisfiesVersion(version: string, range: string): boolean {
  return semver.satisfies(version, range);
}
