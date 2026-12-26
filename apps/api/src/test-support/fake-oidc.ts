import crypto from 'node:crypto';
import http from 'node:http';

import { listenLocal } from './listen';

// ── 마음대로 틀리게 답할 수 있는 가짜 공급자 (시험 전용) ─────────────────────────
//
// 로그인 화면 없이 바로 돌려보낸다. next로 다음 로그인의 사람과, 토큰의 어느 값을 틀리게 할지 정한다.
// 규격을 지키는 진짜 공급자로 하는 시험은 oidc-provider.ts.

const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const stranger = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
const KID = 'test-key';
const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');

export interface NextLogin {
  sub: string;
  email?: string;
  email_verified?: boolean | string;
  name?: string;
  /** id_token에 덮어쓸 값 (iss·aud·exp·nonce를 틀리게) */
  idToken?: Record<string, unknown>;
  /** 공개키에 없는 열쇠로 서명 */
  badSignature?: boolean;
  /** 서명 없는 토큰 (alg: none) */
  unsigned?: boolean;
  /** 이메일을 UserInfo에서만 알려 줌 */
  userinfoOnly?: boolean;
  /** 로그인 대신 이 오류로 돌려보냄 */
  error?: string;
}

export class FakeOidc {
  public issuer = '';
  public readonly clientId = 'fieldstack-test';
  public readonly clientSecret = 'fake-client-secret';
  public next: NextLogin = { sub: 'nobody' };
  /** discovery가 알려 줄 발급자 (없으면 자기 주소) */
  public announcedIssuer: string | null = null;
  /** discovery가 알려 줄 끝점 가운데 바꿀 것 (http·공인 주소로) */
  public endpoints: Record<string, string> = {};
  /** 받은 요청의 "이름:포트 경로" */
  public readonly seen: string[] = [];
  /** 마지막 authorize 요청의 값들 */
  public lastAuthorize = new URLSearchParams();
  private readonly codes = new Map<string, { login: NextLogin; query: URLSearchParams }>();
  private readonly server = http.createServer((req, res) => void this.handle(req, res));

  public async start(): Promise<this> {
    this.issuer = `http://127.0.0.1:${await listenLocal(this.server)}`;
    return this;
  }

  /** 내부망의 다른 이름으로 열린 공급자인 척한다 (이름은 시험이 dns.lookup을 바꿔 127.0.0.1로 풀어 준다) */
  public moveTo(hostname: string): void {
    const url = new URL(this.issuer);
    url.hostname = hostname;
    this.issuer = url.origin;
  }

  public async close(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', this.issuer);
    this.seen.push(`${req.headers.host} ${url.pathname}`);
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    switch (url.pathname) {
      case '/.well-known/openid-configuration':
        return json(200, {
          issuer: this.announcedIssuer ?? this.issuer,
          authorization_endpoint: `${this.issuer}/authorize`,
          token_endpoint: `${this.issuer}/token`,
          userinfo_endpoint: `${this.issuer}/userinfo`,
          jwks_uri: `${this.issuer}/jwks`,
          response_types_supported: ['code'],
          subject_types_supported: ['public'],
          id_token_signing_alg_values_supported: ['RS256'],
          ...this.endpoints,
        });
      case '/jwks':
        return json(200, { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: KID, alg: 'RS256', use: 'sig' }] });
      case '/authorize': {
        this.lastAuthorize = url.searchParams;
        const back = new URL(url.searchParams.get('redirect_uri')!);
        back.searchParams.set('state', url.searchParams.get('state')!);
        if (this.next.error) back.searchParams.set('error', this.next.error);
        else {
          const code = crypto.randomUUID();
          this.codes.set(code, { login: this.next, query: url.searchParams });
          back.searchParams.set('code', code);
        }
        res.writeHead(302, { location: back.href });
        res.end();
        return;
      }
      case '/token': {
        let body = '';
        for await (const chunk of req) body += String(chunk);
        const form = new URLSearchParams(body);
        const found = this.codes.get(form.get('code') ?? '');
        this.codes.delete(form.get('code') ?? '');
        const basic = Buffer.from((req.headers.authorization ?? '').slice(6), 'base64').toString();
        if (decodeURIComponent(basic) !== `${this.clientId}:${this.clientSecret}`) return json(401, { error: 'invalid_client' });
        const challenge = crypto.createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url');
        if (
          !found ||
          found.query.get('code_challenge_method') !== 'S256' ||
          found.query.get('code_challenge') !== challenge ||
          found.query.get('redirect_uri') !== form.get('redirect_uri')
        )
          return json(400, { error: 'invalid_grant' });
        const { login } = found;
        return json(200, {
          access_token: Buffer.from(JSON.stringify(this.profile(login))).toString('base64url'),
          token_type: 'Bearer',
          expires_in: 300,
          id_token: this.idToken(login, found.query.get('nonce')),
        });
      }
      case '/userinfo':
        return json(200, JSON.parse(Buffer.from((req.headers.authorization ?? '').slice(7), 'base64url').toString()));
      default:
        return json(404, { error: 'not_found' });
    }
  }

  private profile({ sub, email, email_verified, name }: NextLogin) {
    return { sub, email, email_verified, name };
  }

  private idToken(login: NextLogin, nonce: string | null): string {
    const now = Math.floor(Date.now() / 1000);
    const payload = {
      ...(login.userinfoOnly ? { sub: login.sub } : this.profile(login)),
      iss: this.issuer,
      aud: this.clientId,
      iat: now,
      exp: now + 300,
      nonce,
      ...login.idToken,
    };
    if (login.unsigned) return `${b64({ alg: 'none' })}.${b64(payload)}.`;
    const input = `${b64({ alg: 'RS256', kid: KID })}.${b64(payload)}`;
    const key = login.badSignature ? stranger : privateKey;
    return `${input}.${crypto.sign('sha256', Buffer.from(input), key).toString('base64url')}`;
  }
}
