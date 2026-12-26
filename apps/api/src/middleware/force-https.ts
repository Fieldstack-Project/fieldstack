import type { RequestHandler } from 'express';

// ── FORCE_HTTPS ─────────────────────────────────────────────────
//
// 이 서버는 http만 받고 https는 앞의 프록시(Tailscale Serve·Cloudflare Tunnel·리버스 프록시)가 맡는다.
// https로 왔는지는 믿는 프록시의 X-Forwarded-Proto로 안다(req.secure — 그래서 TRUST_PROXY가 있어야 켤 수 있다, settings.ts).
//   - https: HSTS를 붙인다
//   - http로 연 화면: https 주소로 돌려보낸다. 화면이 아닌 요청(비밀번호 등을 이미 보낸 뒤)은 403
//   - 상태 검사(/health)와, 프록시를 거치지 않고 서버 컴퓨터에서 연 localhost는 그대로 둔다

const HSTS_SECONDS = 180 * 24 * 3600;
const LOCAL_NAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

function hostnameOf(host: string): string {
  return host.replace(/:\d+$/, '').toLowerCase();
}

export function forceHttps(appUrl: string | undefined): RequestHandler {
  const target = appUrl?.toLowerCase().startsWith('https://') ? new URL(appUrl).origin : null;
  return (req, res, next) => {
    if (req.secure) {
      res.setHeader('Strict-Transport-Security', `max-age=${HSTS_SECONDS}`);
      next();
      return;
    }
    const forwarded = req.get('x-forwarded-for') ?? req.get('x-forwarded-proto');
    const local = forwarded === undefined && LOCAL_NAMES.has(hostnameOf(req.get('host') ?? ''));
    if (local || req.path === '/health' || req.path.startsWith('/health/')) {
      next();
      return;
    }
    if (req.method === 'GET' || req.method === 'HEAD') {
      const origin = target ?? `https://${hostnameOf(req.host ?? '')}`;
      res.redirect(302, `${origin}${req.originalUrl}`);
      return;
    }
    res.status(403).json({ success: false, code: 'HTTPS_REQUIRED', error: 'https 주소로 여세요.' });
  };
}
