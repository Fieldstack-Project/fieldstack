import { Router, type Request } from 'express';
import { z } from 'zod';

import type { DbProvider, SessionToken } from '@fieldstack/core' with { 'resolution-mode': 'import' };

import { resolveSqlitePath } from '../config/data-paths';
import { DB_AUTO_SETUP_ENV, getSettings, maskSecret } from '../config/settings';
import { findEasyNewPin, NewPinSchema } from '../security/admin-pin';
import { NewPasswordSchema, rejectWeakPassword } from '../security/password-rules';
import { classifyDbError } from '../setup/db-errors';
import {
  CONTAINER_NAME,
  getContainerStatus,
  isImagePulled,
  provisionPostgresContainer,
  pullDockerImage,
  waitForPostgres,
} from '../setup/docker';
import { assessDatabase, inspectDatabase, recoveryGuide } from '../setup/existing-data';
import {
  InstallBlockedError,
  type DbConfigInput,
  type InstallEvent,
  type Installer,
} from '../setup/installer';
import { readSetupState } from '../setup/mode';
import {
  detectAllRuntimes,
  provisionViaNative,
  provisionViaSystemd,
} from '../setup/runtime';
import type { SetupCode } from '../setup/setup-code';

// ── 입력 스키마 ───────────────────────────────────────────────

const DbTestBody = z.object({
  provider: z.enum(['postgres', 'sqlite']),
  url: z.string().optional(),
  sqlitePath: z.string().optional(),
});

const SetupCompleteBody = z.object({
  admin: z.object({
    email: z.string().email(),
    password: NewPasswordSchema, // 규칙은 rejectWeakPassword (core validatePassword)
    pin: NewPinSchema,
  }),
  db: DbTestBody,
  options: z
    .object({
      telemetry: z.boolean().default(false),
    })
    .optional(),
});

// ── DB 연결 헬퍼 (싱글턴 getDb() 를 우회, setup 전용 인스턴스) ──
//
// Setup 단계에서는 앱이 아직 초기화되지 않아 getDb() 싱글턴을 사용할 수 없다.
// 환경변수(DATABASE_URL)도 미설정 상태이므로 사용자가 입력한 config로 직접 연결한다.
// 이 함수가 반환하는 인스턴스는 전역 DB 레지스트리와 무관한 임시 연결이다.

export async function openSetupDb(config: DbConfigInput): Promise<DbProvider> {
  if (config.provider === 'postgres') {
    if (!config.url) throw new Error('PostgreSQL URL이 필요합니다.');
    const { PostgresProvider } = await import('@fieldstack/core');
    const db = new PostgresProvider({ connectionString: config.url });
    await db.connect();
    return db;
  } else {
    const { SqliteProvider } = await import('@fieldstack/core');
    // 상대 경로는 데이터 루트 기준. 새 설치이므로 예전 위치(실행 폴더)의 DB 파일은 고르지 않는다.
    const dbPath = resolveSqlitePath(config.sqlitePath, getSettings().paths, {
      allowLegacy: false,
    }).path;
    const db = new SqliteProvider({ connectionString: dbPath });
    await db.connect();
    return db;
  }
}

// ── 환경변수로 정해 둔 DB (Docker Compose 등) ──────────────────
//
// DB_PROVIDER(그리고 postgres면 DATABASE_URL)를 환경변수로 줬다면 설치 마법사는 그 DB를 쓴다.
// 화면에서 다른 DB를 골라도 무시한다 — 앱은 늘 환경변수 쪽에 연결하므로, 다른 DB에 설치하면 어긋난다.
// 비밀번호가 든 URL은 화면에 보내지 않고(가린 값만) 설정 파일에도 쓰지 않는다.

export interface EnvDbConfig extends DbConfigInput {
  fromEnv: true;
}

export function envDbConfig(): EnvDbConfig | null {
  const s = getSettings();
  if (s.dbProvider.source !== 'env') return null;
  if (s.dbProvider.value === 'postgres') {
    if (s.databaseUrl.source !== 'env' || !s.databaseUrl.value) return null;
    return { provider: 'postgres', url: s.databaseUrl.value, fromEnv: true };
  }
  return {
    provider: 'sqlite',
    sqlitePath: s.sqlitePath.source === 'env' ? s.sqlitePath.value : undefined,
    fromEnv: true,
  };
}

/** 화면에 보여 줄 DB 설명 (비밀번호 가림) */
function describeEnvDb(db: EnvDbConfig): string {
  if (db.provider === 'postgres') return maskSecret(db.url ?? '');
  return resolveSqlitePath(db.sqlitePath, getSettings().paths, { allowLegacy: false }).path;
}

/** 이번 설치에 쓸 DB: 환경변수로 정했으면 그것, 아니면 화면 입력 */
export function resolveSetupDb(input: DbConfigInput): DbConfigInput {
  return envDbConfig() ?? input;
}

const AUTO_SETUP_DISABLED = {
  success: false,
  code: 'DB_AUTO_SETUP_DISABLED',
  error: '이 설치에서는 DB 자동 준비를 쓰지 않습니다.',
  hint: `DB 연결 주소(URL)를 직접 입력하세요. (${DB_AUTO_SETUP_ENV}=off — 컨테이너 이미지·리눅스 직접 설치 기본값)`,
} as const;

/** 설치를 마친 요청에만 주는 첫 관리자 세션 */
export interface FirstSession {
  email: string;
  isAdmin: true;
  tokens: SessionToken;
}

export interface SetupRouterDeps {
  setupCode: SetupCode;
  installer: Installer;
  openDb: (config: DbConfigInput) => Promise<DbProvider>;
  /** 설치가 끝난 뒤 방금 만든 관리자의 세션 만들기. 못 만들면 null */
  firstSession?: (req: Request, email: string) => Promise<FirstSession | null>;
}

// ── 라우터 팩토리 ──────────────────────────────────────────────

export function createSetupRouter(deps: SetupRouterDeps): Router {
  const router = Router();
  const { installer, openDb } = deps;

  // GET /setup/status 는 모든 모드에서 같은 곳(routes/health.ts)이 답한다.
  // 그 밖의 설치 API는 모두 설치 코드가 있어야 한다 (첫 관리자 등록·DB 자동 준비 보호).
  router.use(deps.setupCode.middleware());

  // POST /setup/verify-code — 설치 코드 확인 (화면에서 코드를 먼저 확인할 때)
  router.post('/verify-code', (_req, res) => {
    res.json({ success: true, data: { verified: true } });
  });

  // GET /setup/db/options — 이 서버에서 고를 수 있는 DB 설정 방식
  //   autoSetup: 설치 마법사가 DB를 직접 띄울 수 있는지 (컨테이너 안에서는 꺼 둠)
  //   fromEnv:   환경변수로 DB가 정해져 있으면 그 종류와 가린 주소 (화면에서는 고를 수 없음)
  router.get('/db/options', (_req, res) => {
    const env = envDbConfig();
    res.json({
      success: true,
      data: {
        autoSetup: getSettings().dbAutoSetup.value,
        fromEnv: env ? { provider: env.provider, display: describeEnvDb(env) } : null,
      },
    });
  });

  // GET /setup/db/detect — 사용 가능한 DB 런타임 전체 감지 (Docker/systemd/native 병렬)
  router.get('/db/detect', async (_req, res) => {
    if (!getSettings().dbAutoSetup.value) {
      // 자동 준비를 끈 설치(컨테이너)에서는 docker·systemctl·pg_isready를 부르지 않는다
      res.json({ success: true, data: { runtimes: [], dockerContainer: 'unknown', autoSetup: false } });
      return;
    }
    const runtimes = await detectAllRuntimes();
    // Docker 컨테이너 상태는 docker 런타임이 ready일 때만 조회
    const dockerRuntime = runtimes.find((r) => r.id === 'docker');
    const containerStatus =
      dockerRuntime?.status === 'ready' ? await getContainerStatus() : 'unknown';
    res.json({ success: true, data: { runtimes, dockerContainer: containerStatus, autoSetup: true } });
  });

  // POST /setup/db/provision — 런타임별 PostgreSQL 자동 프로비저닝 (SSE 스트리밍)
  // body: { runtime: 'docker' | 'systemd' | 'native' }
  router.post('/db/provision', async (req, res) => {
    if (!getSettings().dbAutoSetup.value) {
      res.status(403).json(AUTO_SETUP_DISABLED);
      return;
    }
    const { runtime = 'docker' } = req.body as { runtime?: string };

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();

    function emit(step: string, status: 'running' | 'done' | 'error', message: string, extra?: object) {
      res.write(`data: ${JSON.stringify({ step, status, message, ...extra })}\n\n`);
    }

    try {
      if (runtime === 'docker') {
        // ── Docker 프로비저닝 ──────────────────────────────────

        // 기존 컨테이너 확인
        emit('container', 'running', '기존 컨테이너를 확인하는 중...');
        const containerStatus = await getContainerStatus();
        if (containerStatus === 'running') {
          emit('container', 'error', `'${CONTAINER_NAME}' 컨테이너가 이미 실행 중입니다. 연결 URL을 직접 입력해주세요.`);
          res.end();
          return;
        }
        // stopped 상태는 provisionPostgresContainer() 내부에서 자동 제거 후 재생성

        // 이미지 pull (최초 1회)
        const alreadyPulled = await isImagePulled();
        if (!alreadyPulled) {
          emit('pull', 'running', 'PostgreSQL 이미지를 다운로드하는 중입니다. 최초 실행 시 수 분이 소요될 수 있습니다.');
          await pullDockerImage((msg) => {
            const trimmed = msg.length > 80 ? msg.slice(0, 80) + '…' : msg;
            emit('pull', 'running', trimmed);
          });
        }
        emit('pull', 'done', 'PostgreSQL 이미지 준비 완료');

        // 컨테이너 생성 및 시작
        emit('container', 'running', 'PostgreSQL 컨테이너를 시작하는 중...');
        const { connectionUrl, port } = await provisionPostgresContainer();
        emit('container', 'done', `컨테이너 시작 완료 (포트 ${port})`);

        // 연결 준비 대기
        emit('ready', 'running', 'PostgreSQL 초기화 대기 중... (최대 60초)');
        await waitForPostgres(connectionUrl);
        emit('ready', 'done', '연결 준비 완료', { connectionUrl });
      } else if (runtime === 'systemd') {
        // ── systemd 프로비저닝 ────────────────────────────────
        // 클라이언트가 /setup/db/detect 응답에서 serviceName을 가지고 있으나
        // provision 요청에 포함하지 않으므로, 여기서 다시 감지하여 serviceName을 추출한다.
        const { detectAllRuntimes: refresh } = await import('../setup/runtime.js');
        const runtimes = await refresh();
        const systemdInfo = runtimes.find((r: { id: string }) => r.id === 'systemd');
        const serviceName = (systemdInfo?.details['serviceName'] as string | undefined) ?? 'postgresql';

        emit('service', 'running', `systemctl start ${serviceName} 실행 중...`);
        const { connectionUrl, port } = await provisionViaSystemd(serviceName, (msg) => {
          emit('service', 'running', msg);
        });
        emit('service', 'done', `서비스 시작 및 DB 생성 완료 (포트 ${port})`);
        emit('ready', 'done', '연결 준비 완료', { connectionUrl });
      } else if (runtime === 'native') {
        // ── Native 프로비저닝 ────────────────────────────────
        emit('native', 'running', '로컬 PostgreSQL에서 DB와 사용자를 생성하는 중...');
        const { connectionUrl, port } = await provisionViaNative((msg) => {
          emit('native', 'running', msg);
        });
        emit('native', 'done', `완료 (포트 ${port})`);
        emit('ready', 'done', '연결 준비 완료', { connectionUrl });
      } else {
        emit('error', 'error', `알 수 없는 런타임: ${runtime}`);
      }

      res.end();
    } catch (err) {
      emit('error', 'error', '자동 설치 중 오류가 발생했습니다.', {
        error: (err as Error).message,
      });
      res.end();
    }
  });

  // POST /setup/db/test — DB 연결 테스트 + 기존 데이터 확인 (읽기만 함)
  router.post('/db/test', async (req, res) => {
    const parsed = DbTestBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: parsed.error.flatten() });
      return;
    }

    let db: DbProvider | null = null;
    try {
      db = await openDb(resolveSetupDb(parsed.data));
    } catch (err) {
      const info = classifyDbError(err);
      res.status(400).json({
        success: false,
        code: info.code,
        error: info.message,
        hint: info.hint,
        detail: info.detail,
      });
      return;
    }
    try {
      const attemptId = readSetupState()?.attemptId ?? '';
      const assessment = assessDatabase(await inspectDatabase(db), attemptId);
      if (assessment.evidence.length > 0) {
        res.status(409).json({
          success: false,
          code: 'EXISTING_DATA',
          error: '연결은 됐지만 이 DB에는 기존 데이터가 있어 새 설치에 쓸 수 없습니다.',
          hint: '원래 설치를 되살리려면 아래 안내를 따르고, 새로 설치하려면 빈 DB를 입력하세요.',
          evidence: assessment.evidence,
          guide: recoveryGuide(assessment.evidence, getSettings().paths),
        });
        return;
      }
      res.json({ success: true, data: { connected: true, resumable: assessment.ownAttempt } });
    } catch (err) {
      const info = classifyDbError(err);
      res.status(400).json({
        success: false,
        code: info.code,
        error: `연결은 됐지만 확인 중 오류: ${info.message}`,
        hint: info.hint,
        detail: info.detail,
      });
    } finally {
      await db.disconnect().catch(() => undefined);
    }
  });

  // POST /setup/complete — 설치 (Server-Sent Events로 단계별 진행 상황)
  //   단계: db_connect → db_check → db_migrate → admin_create → config_save → lock_write → app_start
  //   모두 끝나면 마지막 이벤트 { step: 'session', session } 으로 방금 만든 관리자의 세션을 준다 — 설치를 실제로 마친
  //   이 응답에만 한 번. 다시 부르면 앱 모드라 409이고(mountSetupClosed), 토큰은 응답 본문에만 있다(주소·로그에 없음).
  //   시작 전에 막히는 경우(이미 설치됨·진행 중·기존 데이터·필수 설정 없음)는 SSE가 아니라 JSON 오류로 답한다.
  router.post('/complete', async (req, res) => {
    const parsed = SetupCompleteBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, code: 'INVALID_INPUT', error: parsed.error.flatten() });
      return;
    }
    if (await rejectWeakPassword(res, parsed.data.admin.password)) return;
    const easyPin = await findEasyNewPin(parsed.data.admin.pin);
    if (easyPin) {
      res.status(400).json({ success: false, code: 'EASY_PIN', error: easyPin });
      return;
    }

    try {
      installer.preflight();
    } catch (err) {
      if (err instanceof InstallBlockedError) {
        res.status(err.httpStatus).json(err.toJSON());
        return;
      }
      throw err;
    }

    // SSE 헤더 설정 (마지막에 토큰이 있으므로 어디에도 저장하지 않게)
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();

    const emit = (event: InstallEvent) => {
      if (!res.writableEnded) res.write(`data: ${JSON.stringify(event)}\n\n`);
    };

    try {
      // 응답이 끊겨도(브라우저를 닫아도) 설치는 끝까지 진행한다.
      const result = await installer.run({ admin: parsed.data.admin, db: resolveSetupDb(parsed.data.db) }, emit);
      // 화면을 닫아 받을 사람이 없으면 세션을 만들지 않는다
      if (result === 'done' && !res.destroyed) {
        const session = await deps.firstSession?.(req, parsed.data.admin.email);
        if (session) res.write(`data: ${JSON.stringify({ step: 'session', status: 'done', session })}\n\n`);
      }
    } catch (err) {
      // preflight를 통과한 직후라 거의 없지만, 같은 순간 다른 요청이 먼저 시작한 경우
      if (err instanceof InstallBlockedError) {
        emit({ step: 'db_connect', status: 'error', message: err.message, code: err.code, hint: err.hint });
      } else {
        emit({
          step: 'db_connect',
          status: 'error',
          message: '설치 중 오류가 났습니다.',
          code: 'SETUP_FAILED',
          hint: '다시 시도해 보세요.',
          error: classifyDbError(err).detail,
        });
      }
    }
    res.end();
  });

  return router;
}
