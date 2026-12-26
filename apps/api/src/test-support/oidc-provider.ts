import http from 'node:http';

import { listenLocal } from './listen';

// ── 시험용 싱글 사인온 공급자 (진짜 OIDC 서버: oidc-provider) ──────────────────
//
// 이 PC 안(127.0.0.1)에서만 도는 가짜 공급자다. 비밀번호 없이 시험 계정을 고르면 로그인된다. 운영에는 쓰지 않는다.
// 자동 시험(integration/oidc.test.ts)과 손으로 해 보는 미리보기(test-support/oidc-provider-cli.ts)가 함께 쓴다.
// 일부러 틀린 응답을 주는 공급자는 fake-oidc.ts.

export interface TestAccount {
  sub: string;
  email?: string;
  email_verified?: boolean;
  name?: string;
}

export interface TestProviderOptions {
  clientId: string;
  clientSecret: string;
  redirectUris: string[];
  accounts: TestAccount[];
  /** 없으면 빈 포트 */
  port?: number;
  /** 발급자 주소에 쓸 이름 (기본 127.0.0.1). 여는 곳은 늘 127.0.0.1이라, 이 이름이 거기로 풀리게 해야 한다 */
  hostname?: string;
}

export interface TestProvider {
  issuer: string;
  close(): Promise<void>;
}

const escapeHtml = (v: string) => v.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

function accountPage(uid: string, accounts: TestAccount[]): string {
  const buttons = accounts
    .map(
      (a) =>
        `<button name="account" value="${escapeHtml(a.sub)}"><b>${escapeHtml(a.name ?? a.sub)}</b><br>${escapeHtml(a.email ?? '(no email)')} · email_verified: ${String(a.email_verified ?? false)}</button>`,
    )
    .join('');
  return `<!doctype html><meta charset="utf-8"><title>Test sign-in</title>
<style>body{font:16px system-ui;max-width:420px;margin:40px auto;padding:0 16px}button{display:block;width:100%;margin:8px 0;padding:12px;text-align:left;font:inherit;cursor:pointer}</style>
<h1>시험용 공급자 / Test provider</h1><p>계정을 고르면 로그인됩니다. Pick an account.</p>
<form method="post" action="/interaction/${uid}">${buttons}<button name="account" value="">취소 / Cancel</button></form>`;
}

async function readForm(req: http.IncomingMessage): Promise<URLSearchParams> {
  let body = '';
  for await (const chunk of req) body += String(chunk);
  return new URLSearchParams(body);
}

export async function startTestProvider(opts: TestProviderOptions): Promise<TestProvider> {
  const { default: Provider } = await import('oidc-provider');
  const server = http.createServer();
  if (opts.port) await new Promise<void>((resolve) => server.listen(opts.port, '127.0.0.1', resolve));
  const port = opts.port ?? (await listenLocal(server));
  const issuer = `http://${opts.hostname ?? '127.0.0.1'}:${port}`;

  const provider = new Provider(issuer, {
    clients: [{ client_id: opts.clientId, client_secret: opts.clientSecret, redirect_uris: opts.redirectUris }],
    claims: { openid: ['sub'], email: ['email', 'email_verified'], profile: ['name'] },
    findAccount: (_ctx, sub) => {
      const account = opts.accounts.find((a) => a.sub === sub);
      return account && { accountId: sub, claims: () => ({ ...account }) };
    },
    features: { devInteractions: { enabled: false } },
    interactions: { url: (_ctx, interaction) => `/interaction/${interaction.uid}` },
    // 동의 화면은 건너뛴다
    loadExistingGrant: async (ctx) => {
      const grant = new ctx.oidc.provider.Grant({
        clientId: ctx.oidc.client!.clientId,
        accountId: ctx.oidc.session!.accountId!,
      });
      grant.addOIDCScope('openid email profile');
      await grant.save();
      return grant;
    },
    cookies: { keys: ['fieldstack-test-only'] },
  });

  const handle = provider.callback();
  server.on('request', (req, res) => {
    const uid = /^\/interaction\/([\w-]+)$/.exec(req.url ?? '')?.[1];
    if (!uid) return void handle(req, res);
    void (async () => {
      if (req.method !== 'POST') {
        await provider.interactionDetails(req, res);
        res.setHeader('content-type', 'text/html; charset=utf-8');
        res.end(accountPage(uid, opts.accounts));
        return;
      }
      const accountId = (await readForm(req)).get('account');
      const result = accountId ? { login: { accountId } } : { error: 'access_denied', error_description: 'cancelled' };
      await provider.interactionFinished(req, res, result, { mergeWithLastSubmission: false });
    })().catch((err: unknown) => {
      res.statusCode = 400;
      res.end((err as Error).message);
    });
  });

  return {
    issuer,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
