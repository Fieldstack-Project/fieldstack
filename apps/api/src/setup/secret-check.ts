import { detectRuntimeKind, type RuntimeKind } from '../config/data-dir-check';

// 운영 모드(NODE_ENV=production)에 필요한 비밀값 확인 (5부 F5 후속).
// 설치 마법사 첫 화면이 "무엇을 어디에 넣어야 하는지" 미리 알려 주려고 쓴다.
// 이름과 문제 종류만 돌려준다 — 값·길이·일부 글자는 절대 넣지 않는다.

export type SecretName = 'JWT_SECRET' | 'JWT_REFRESH_SECRET';

export interface SecretWarning {
  name: SecretName;
  /** missing = 없음, too_short = 32글자보다 짧음 */
  problem: 'missing' | 'too_short';
  /** true 면 설치를 시작할 수 없거나 설치 뒤 앱이 시작되지 않는다 */
  blocksInstall: boolean;
}

export interface SecretCheck {
  /** 어디에 넣으면 되는지 안내를 고르려고: 운영 이미지(컨테이너) / systemd 서비스 / 직접 실행 */
  runtime: RuntimeKind;
  platform: 'railway' | null;
  warnings: SecretWarning[];
}

const MIN_LENGTH = 32;

/** 운영 모드가 아니거나 문제가 없으면 null */
export function checkProductionSecrets(env: NodeJS.ProcessEnv = process.env): SecretCheck | null {
  if (env['NODE_ENV'] !== 'production') return null;
  const warnings: SecretWarning[] = [];
  for (const name of ['JWT_SECRET', 'JWT_REFRESH_SECRET'] as const) {
    const value = env[name]?.trim() ?? '';
    if (value.length === 0) {
      // JWT_SECRET이 없으면 설치를 막는다. JWT_REFRESH_SECRET이 없으면 개발용 기본값을 써서 위험하다.
      warnings.push({ name, problem: 'missing', blocksInstall: name === 'JWT_SECRET' });
    } else if (value.length < MIN_LENGTH) {
      // 짧으면 앱 시작 때 환경변수 검사(CONFIG_INVALID)에서 멈춘다
      warnings.push({ name, problem: 'too_short', blocksInstall: true });
    }
  }
  if (warnings.length === 0) return null;
  const runtime = detectRuntimeKind(env);
  return { runtime: runtime.kind, platform: runtime.platform, warnings };
}
