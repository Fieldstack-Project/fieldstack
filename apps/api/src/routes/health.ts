import { Router, type RequestHandler } from 'express';

import { getSettings } from '../config/settings';
import type { SecretCheck } from '../setup/secret-check';

// ── 상태 확인 API (모든 모드에서 같은 곳이 답함) ────────────────
//
// GET /health        살아 있는지 (기존 의미 유지: 서버가 답하면 항상 HTTP 200, status 'ok').
//                    문제가 있으면 status가 'degraded'이고, mode·installed·ready·db로 무엇이 문제인지 알려 준다.
// GET /health/ready  요청을 받을 준비가 됐는지 (준비됨 + DB 정상일 때만 200, 아니면 503) — 컨테이너 상태 검사용
// GET /setup/status  화면이 어떤 화면을 보여 줄지 정할 때 쓰는 상태.
//                    기존 의미 유지: installed는 "설치 표시가 있는지" (false면 설치 마법사).

/** 서버 모드 */
export type RuntimeMode =
  | 'setup' // 새 설치 — 설치 마법사
  | 'recovery_needed' // 설치 표시는 없는데 기존 데이터가 있음 — 새 관리자 등록을 막고 복구 안내
  | 'installing' // 설치 마법사가 설치를 진행 중
  | 'starting' // 앱 모드로 시작하는 중 (DB 연결·마이그레이션·모듈)
  | 'ready' // 앱 모드 — 로그인 가능
  | 'error' // 설치는 됐지만 앱을 시작하지 못함 (DB 장애·권한·설정 누락 등)
  | 'stopping' // 끄는 중 / 모드 전환 중
  | 'restoring'; // 백업에서 복원하는 중 (앱을 잠깐 멈춤)

export interface RuntimeError {
  code: string;
  message: string;
  hint: string;
  detail?: string;
  retryable: boolean;
  /** 자동으로 다시 시도할 시각 */
  nextRetryAt?: string;
}

export interface SetupStatus {
  installed: boolean;
  ready: boolean;
  state: RuntimeMode;
  /** 설치 API에 설치 코드가 필요한지 (설치 마법사 화면에서만) */
  setupCodeRequired?: boolean;
  /** 환경변수로 정한 JWT 비밀값이 너무 짧을 때 (설치 마법사 화면에서만, 이름·문제 종류만 — 값은 없음) */
  secrets?: SecretCheck;
  /** 설치 중이면 지금 단계 */
  setupStep?: string;
  /** recovery_needed일 때: 찾은 흔적과 복구 안내 */
  recovery?: { evidence: { kind: string; message: string; path?: string }[]; guide: string[] };
  /** error일 때: 이유와 안내 */
  error?: RuntimeError;
}

export interface DbHealth {
  status: 'ok' | 'error' | 'not_connected';
  code?: string;
}

export interface StatusSource {
  status(): SetupStatus;
  /** 앱 모드면 DB에 짧게 물어본다 */
  dbHealth(): Promise<DbHealth>;
}

function version(): string {
  return process.env['npm_package_version'] ?? '0.0.0';
}

async function healthBody(source: StatusSource) {
  const s = source.status();
  const db = s.state === 'ready' ? await source.dbHealth() : ({ status: 'not_connected' } as DbHealth);
  const problem = s.state === 'error' || s.state === 'recovery_needed' || db.status === 'error';
  return {
    status: problem ? ('degraded' as const) : ('ok' as const),
    version: version(),
    timestamp: new Date().toISOString(),
    mode: s.state,
    installed: s.installed,
    ready: s.ready && db.status === 'ok',
    db,
    ...(s.error ? { error: { code: s.error.code, message: s.error.message } } : {}),
  };
}

export function createHealthRouter(source: StatusSource): Router {
  const router = Router();
  router.get('/', async (_req, res) => {
    res.json(await healthBody(source));
  });
  router.get('/ready', async (_req, res) => {
    const body = await healthBody(source);
    res.status(body.ready ? 200 : 503).json(body);
  });
  return router;
}

export function createSetupStatusHandler(source: StatusSource): RequestHandler {
  return (_req, res) => {
    // defaultLanguage: 저장된 언어도, 맞는 브라우저 언어도 없을 때 화면이 쓰는 서버 기본 언어 (DEFAULT_LANGUAGE)
    res.json({ success: true, data: { ...source.status(), defaultLanguage: getSettings().defaultLanguage.value } });
  };
}
