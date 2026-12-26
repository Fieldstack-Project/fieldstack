/* eslint-disable no-console -- 손으로 띄우는 시험 도구 */
import { startTestProvider } from './oidc-provider';

// 화면에서 싱글 사인온을 해 볼 때 쓰는 가짜 공급자: pnpm --filter @fieldstack/api oidc:test-provider -- <포트> <앱 주소...>
// 이 PC(127.0.0.1)에서만 열린다. 클라이언트 시크릿은 아래에 적힌 시험용 값이라 비밀이 아니다.

const CLIENT = { clientId: 'fieldstack-test', clientSecret: 'test-only-not-a-secret' };
const ACCOUNTS = [
  { sub: 'admin', email: 'admin@example.test', email_verified: true, name: '관리자 (확인된 이메일)' },
  { sub: 'mina', email: 'mina@example.test', email_verified: true, name: '미나 (확인된 이메일)' },
  { sub: 'joon', email: 'joon@example.test', email_verified: false, name: '준 (확인 안 된 이메일)' },
  { sub: 'nomail', name: '이메일을 주지 않는 계정' },
];

const args = process.argv.slice(2).filter((a) => a !== '--');
const port = Number(args[0] ?? 3171);
const apps = args.length > 1 ? args.slice(1) : ['http://127.0.0.1:3170', 'http://localhost:3170'];

startTestProvider({
  ...CLIENT,
  port,
  redirectUris: apps.map((a) => `${a.replace(/\/+$/, '')}/auth/oidc/callback`),
  accounts: ACCOUNTS,
})
  .then(({ issuer }) => {
    console.log('시험용 싱글 사인온 공급자 (Ctrl+C로 끝냄)');
    console.log(`  발급자 URL        ${issuer}`);
    console.log(`  클라이언트 ID     ${CLIENT.clientId}`);
    console.log(`  클라이언트 시크릿 ${CLIENT.clientSecret}`);
    for (const a of ACCOUNTS) console.log(`  계정 ${a.sub}: ${a.email ?? '(이메일 없음)'} email_verified=${String(a.email_verified ?? false)}`);
  })
  .catch((err: unknown) => {
    console.error((err as Error).message);
    process.exit(1);
  });
