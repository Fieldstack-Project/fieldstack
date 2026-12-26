import { detectRuntimeKind, type RuntimeKind } from '../config/data-dir-check';
import { MIN_JWT_SECRET_LENGTH } from '../config/settings';

// 환경변수로 정한 JWT 비밀값이 너무 짧은지 확인 (5부 F5 후속).
// 비워 두면 데이터 폴더에 저절로 만들므로(config/jwt-secrets.ts) 없는 것은 문제가 아니다.
// 설치 마법사 첫 화면이 "무엇을 어디에서 고쳐야 하는지" 미리 알려 주려고 쓴다.
// 이름과 문제 종류만 돌려준다 — 값·길이·일부 글자는 절대 넣지 않는다.

export type SecretName = 'JWT_SECRET' | 'JWT_REFRESH_SECRET';

export interface SecretWarning {
  name: SecretName;
  /** too_short = 32글자보다 짧음 (고치기 전에는 설치도 앱 시작도 하지 않는다) */
  problem: 'too_short';
}

export interface SecretCheck {
  /** 어디에 넣으면 되는지 안내를 고르려고: 운영 이미지(컨테이너) / systemd 서비스 / 직접 실행 */
  runtime: RuntimeKind;
  platform: 'railway' | null;
  warnings: SecretWarning[];
}

/** 문제가 없으면 null */
export function checkJwtSecrets(env: NodeJS.ProcessEnv = process.env): SecretCheck | null {
  const names: SecretName[] = ['JWT_SECRET', 'JWT_REFRESH_SECRET'];
  const warnings = names
    .filter((name) => {
      const length = env[name]?.trim().length ?? 0;
      return length > 0 && length < MIN_JWT_SECRET_LENGTH;
    })
    .map((name): SecretWarning => ({ name, problem: 'too_short' }));
  if (warnings.length === 0) return null;
  const runtime = detectRuntimeKind(env);
  return { runtime: runtime.kind, platform: runtime.platform, warnings };
}
