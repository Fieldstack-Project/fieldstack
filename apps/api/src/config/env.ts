import { z } from 'zod';
import { formatLogLine } from '../logging/format';

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  // Database
  DB_PROVIDER: z.enum(['postgres', 'sqlite']).default('postgres'),
  DATABASE_URL: z.string().url().optional(),
  SQLITE_PATH: z.string().optional(),
  // Auth
  TOTP_ISSUER: z.string().default('Fieldstack'),
});
// JWT 비밀값·APP_URL 등 나머지 켜기 전 설정은 settings.ts가 읽는다.
// DATABASE_URL 존재 여부는 initDb() 호출 시 검증한다.
// Setup 모드에서는 DB 설정이 아직 없으므로 여기서 강제 검증하지 않는다.

export type Env = z.infer<typeof EnvSchema>;

/** 환경변수 오류 — 실행 중(모드 전환 중)에는 프로세스를 끄지 않고 이 오류를 던진다. */
export class EnvError extends Error {
  public constructor(public readonly issues: string[]) {
    super(`잘못된 환경변수: ${issues.join('; ')}`);
    this.name = 'EnvError';
  }
}

/** `KEY=`처럼 비워 둔 값은 지정하지 않은 것으로 본다 (Compose가 빈 값을 넘겨 줄 때) */
function withoutBlanks(raw: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(raw).filter(([, v]) => v !== undefined && v.trim() !== ''));
}

/** validateEnv와 같지만 프로세스를 끄지 않고 EnvError를 던진다. */
export function parseEnv(raw: NodeJS.ProcessEnv): Env {
  const result = EnvSchema.safeParse(withoutBlanks(raw));
  if (!result.success) {
    const issues = Object.entries(result.error.flatten().fieldErrors).map(
      ([field, issue]) => `${field}: ${(issue as string[]).join(', ')}`,
    );
    throw new EnvError(issues);
  }
  return result.data;
}

export function validateEnv(raw: NodeJS.ProcessEnv): Env {
  const result = EnvSchema.safeParse(withoutBlanks(raw));

  if (!result.success) {
    console.error(formatLogLine('api', 'Invalid environment variables:', 'error'));
    for (const [field, issue] of Object.entries(result.error.flatten().fieldErrors)) {
      console.error(formatLogLine('api', `${field}: ${(issue as string[]).join(', ')}`, 'error'));
    }
    process.exit(1);
  }

  return result.data;
}
