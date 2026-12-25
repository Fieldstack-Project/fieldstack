import type { DbProvider } from '@fieldstack/core' with { 'resolution-mode': 'import' };

import { getSettings } from '../config/settings';
import { log } from '../middleware/logger';
import { classifyDbError, type DbErrorInfo } from './db-errors';
import { checkProductionSecrets } from './secret-check';
import {
  assessDatabase,
  findFileEvidence,
  inspectDatabase,
  recoveryGuide,
  type Evidence,
} from './existing-data';
import {
  beginSetupAttempt,
  clearSetupState,
  getInstallState,
  markInstalled,
  readSetupState,
  recordSetupStep,
  writeConfig,
  type SetupState,
} from './mode';

// ── 설치 실행기 ─────────────────────────────────────────────────
//
// 단계: DB 연결 → 기존 데이터 확인 → 스키마(마이그레이션) → 관리자 만들기 → 설정 저장 → 설치 표시 저장 → 앱 시작
//
// 다시 시도해도 안전하게:
//   - 마이그레이션은 파일마다 트랜잭션이고 적용 기록을 남기므로 다시 돌려도 이어서 적용된다.
//   - 관리자 만들기는 한 트랜잭션(계정·화이트리스트·PIN·설치 ID)이라 중간에 끊기면 아무것도 남지 않는다.
//     트랜잭션이 끝난 뒤(설정 저장 전)에 끊겼다면, 다시 시도할 때 DB의 설치 ID가 이번 시도의 ID와 같으므로
//     "이번 설치가 만든 관리자"로 보고 새 입력값으로 바꿔 만든다. ID가 다르면 기존 데이터로 보고 막는다.
//   - 설정 파일·설치 표시는 임시 파일에 쓴 뒤 이름을 바꾸므로 반쯤 쓴 파일이 남지 않는다.
//
// 관리자가 둘 생기지 않게:
//   - 이 프로세스 안에서는 설치를 한 번에 하나만 돌린다 (진행 중이면 두 번째 요청은 409).
//   - DB 안에서는 관리자 트랜잭션 안에서 계정 수를 다시 세고, PostgreSQL이면 트랜잭션 잠금
//     (pg_advisory_xact_lock)으로 다른 프로세스의 설치와도 차례를 지킨다.

export type InstallStep =
  | 'db_connect'
  | 'db_check'
  | 'db_migrate'
  | 'admin_create'
  | 'config_save'
  | 'lock_write'
  | 'app_start';

export const INSTALL_STEPS: InstallStep[] = [
  'db_connect',
  'db_check',
  'db_migrate',
  'admin_create',
  'config_save',
  'lock_write',
  'app_start',
];

export interface InstallEvent {
  step: InstallStep;
  status: 'running' | 'done' | 'error';
  message: string;
  error?: string;
  code?: string;
  hint?: string;
  evidence?: Evidence[];
  guide?: string[];
}

export interface DbConfigInput {
  provider: 'postgres' | 'sqlite';
  url?: string;
  sqlitePath?: string;
  /** 환경변수로 정해진 DB — 설정 파일에는 종류만 쓰고 주소(비밀번호 포함)는 쓰지 않는다 */
  fromEnv?: boolean;
}

export interface InstallInput {
  admin: { email: string; password: string; pin: string };
  db: DbConfigInput;
}

export type StartAppResult =
  | { ok: true }
  | { ok: false; error: { code: string; message: string; hint: string; detail?: string } };

export interface InstallerDeps {
  /** 사용자가 입력한 설정으로 DB에 연결 (설치 전용 임시 연결) */
  openDb(cfg: DbConfigInput): Promise<DbProvider>;
  /** Core 마이그레이션 폴더 */
  migrationsDir: string;
  /** 설치 표시를 쓴 뒤 같은 프로세스에서 앱 모드로 전환 */
  startApp(): Promise<StartAppResult>;
  /** 테스트용: 단계가 끝날 때마다 불림 (여기서 던지면 그 단계 직후 끊긴 것처럼 된다) */
  afterStep?(step: InstallStep): void | Promise<void>;
}

/** 설치를 시작하기 전에 막는 이유 (HTTP 오류로 돌려줌) */
export class InstallBlockedError extends Error {
  public constructor(
    public readonly httpStatus: number,
    public readonly code: string,
    message: string,
    public readonly hint: string,
    public readonly evidence?: Evidence[],
    public readonly guide?: string[],
  ) {
    super(message);
    this.name = 'InstallBlockedError';
  }

  public toJSON() {
    return {
      success: false,
      code: this.code,
      error: this.message,
      hint: this.hint,
      ...(this.evidence ? { evidence: this.evidence } : {}),
      ...(this.guide ? { guide: this.guide } : {}),
    };
  }
}

/** 단계 안에서 난 오류 (SSE error 이벤트로 보냄) */
class StepError extends Error {
  public constructor(
    public readonly code: string,
    message: string,
    public readonly hint: string,
    public readonly detail?: string,
    public readonly evidence?: Evidence[],
    public readonly guide?: string[],
  ) {
    super(message);
    this.name = 'StepError';
  }
}

function dbStepError(info: DbErrorInfo, prefix?: string): StepError {
  return new StepError(info.code, prefix ? `${prefix}: ${info.message}` : info.message, info.hint, info.detail);
}

const STEP_MESSAGES: Record<InstallStep, { running: string; done: string }> = {
  db_connect: { running: 'DB에 연결하는 중...', done: 'DB 연결 완료' },
  db_check: { running: '기존 데이터가 있는지 확인하는 중...', done: '새 설치로 확인됨' },
  db_migrate: { running: '스키마를 준비하는 중...', done: '스키마 준비 완료' },
  admin_create: { running: '관리자 계정을 만드는 중...', done: '관리자 계정 생성 완료' },
  config_save: { running: '설정을 저장하는 중...', done: '설정 저장 완료' },
  lock_write: { running: '설치 상태를 저장하는 중...', done: '설치 상태 저장 완료' },
  app_start: { running: '앱을 시작하는 중...', done: '앱 시작 완료 — 로그인 화면으로 이동합니다.' },
};

// 설치용 트랜잭션 잠금 번호 (아무 값이나 고정)
const INSTALL_LOCK_KEY = 4_215_000_401;

export class Installer {
  private running = false;
  private step: InstallStep | null = null;
  /** 진행 중인 설치 (끝나면 풀림) — 서버를 끌 때 기다린다 */
  private current: Promise<unknown> | null = null;

  public constructor(private readonly deps: InstallerDeps) {}

  public get inProgress(): boolean {
    return this.running;
  }

  /**
   * 진행 중인 설치가 끝날 때까지 기다린다 (없으면 바로). 서버를 끌 때(시험 정리 포함) 부른다 —
   * 설치가 아직 돌면서 설정·설치 표시를 쓰는 동안 데이터 폴더를 지우거나 설정을 비우지 않게.
   * 설치가 멈춰 버린 경우를 위해 기다리는 시간에는 끝이 있다.
   */
  public async whenIdle(maxWaitMs = 30_000): Promise<void> {
    const current = this.current;
    if (!current) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      current.catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, maxWaitMs);
        timer.unref?.();
      }),
    ]);
    if (timer) clearTimeout(timer);
  }

  public get currentStep(): InstallStep | null {
    return this.running ? this.step : null;
  }

  /** 지금 시작해도 되는지 검사한다. 안 되면 InstallBlockedError. */
  public preflight(): void {
    if (getInstallState().installed) {
      throw new InstallBlockedError(
        409,
        'ALREADY_INSTALLED',
        '이미 설치되어 있습니다.',
        '로그인 화면에서 기존 관리자 계정으로 로그인하세요.',
      );
    }
    if (this.running) {
      throw new InstallBlockedError(
        409,
        'SETUP_IN_PROGRESS',
        '다른 설치 요청이 진행 중입니다.',
        '진행 중인 설치가 끝날 때까지 기다린 뒤 화면을 새로 고치세요.',
      );
    }
    const paths = getSettings().paths;
    const evidence = findFileEvidence(paths, readSetupState()?.attemptId ?? null);
    if (evidence.length > 0) {
      throw new InstallBlockedError(
        409,
        'EXISTING_DATA',
        '설치 표시는 없지만 기존 데이터가 있어 새 관리자를 만들지 않았습니다.',
        '아래 안내에 따라 원래 설치를 되살리거나, 데이터를 백업한 뒤 정리하세요.',
        evidence,
        recoveryGuide(evidence, paths),
      );
    }
    const env = process.env;
    if (env['NODE_ENV'] === 'production' && !env['JWT_SECRET']?.trim()) {
      throw new InstallBlockedError(
        400,
        'CONFIG_MISSING_SECRET',
        '운영 모드에 필요한 JWT_SECRET 환경변수가 없습니다.',
        'JWT_SECRET(32글자 이상)을 환경변수로 정하고 서버를 다시 시작한 뒤 설치하세요. 설치 전이라 아무것도 저장하지 않았습니다.',
      );
    }
    // 32글자보다 짧으면 설치 뒤 앱 시작(환경변수 검사)에서 멈추므로 설치 전에 막는다
    const short = (checkProductionSecrets(env)?.warnings ?? []).filter((w) => w.problem === 'too_short');
    if (short.length > 0) {
      throw new InstallBlockedError(
        400,
        'CONFIG_INVALID',
        `${short.map((w) => w.name).join('·')} 값이 32글자보다 짧습니다.`,
        '32글자 이상인 무작위 값으로 바꾸고 서버를 다시 시작한 뒤 설치하세요. 설치 전이라 아무것도 저장하지 않았습니다.',
      );
    }
  }

  /**
   * 설치를 실행한다. preflight를 통과하지 못하면 InstallBlockedError를 바로 던진다(이벤트 없음).
   * 단계 오류는 error 이벤트로 알리고 'failed'를 돌려준다.
   */
  public run(input: InstallInput, emit: (event: InstallEvent) => void): Promise<'done' | 'failed'> {
    this.preflight();
    // preflight와 같은 동기 구간에서 표시 → 동시에 들어온 두 번째 요청은 preflight에서 409
    this.running = true;
    this.step = 'db_connect';
    const job = this.execute(input, emit);
    this.current = job;
    void job.finally(() => {
      if (this.current === job) this.current = null;
    });
    return job;
  }

  private async execute(input: InstallInput, emit: (event: InstallEvent) => void): Promise<'done' | 'failed'> {

    let db: DbProvider | null = null;
    const send = (event: InstallEvent) => {
      if (event.status === 'error') {
        log.error('setup', `${event.step}: ${event.message}${event.error ? ` — ${event.error}` : ''}`);
      } else if (event.status === 'done') {
        log.info('setup', `${event.step}: ${event.message}`);
      }
      try {
        emit(event);
      } catch {
        // 응답이 끊겨도 설치는 끝까지 진행한다
      }
    };
    const begin = (step: InstallStep) => {
      this.step = step;
      send({ step, status: 'running', message: STEP_MESSAGES[step].running });
    };
    let state: SetupState | null = null;
    const finish = async (step: InstallStep, message?: string) => {
      if (state && step !== 'app_start' && step !== 'lock_write') state = recordSetupStep(state, step);
      send({ step, status: 'done', message: message ?? STEP_MESSAGES[step].done });
      await this.deps.afterStep?.(step);
    };

    try {
      state = beginSetupAttempt();
      const attemptId = state.attemptId;

      // 1. DB 연결
      begin('db_connect');
      try {
        db = await this.deps.openDb(input.db);
      } catch (err) {
        throw dbStepError(classifyDbError(err));
      }
      await finish('db_connect');

      // 2. 기존 데이터 확인 (DB를 바꾸지 않고 읽기만)
      begin('db_check');
      let ownAttempt = false;
      try {
        const assessment = assessDatabase(await inspectDatabase(db), attemptId);
        ownAttempt = assessment.ownAttempt;
        if (assessment.evidence.length > 0) {
          throw new StepError(
            'EXISTING_DATA',
            '이 DB에는 기존 데이터가 있어 새 관리자를 만들지 않았습니다.',
            '아래 안내를 확인하세요. 다른(빈) DB를 쓰려면 구성 화면으로 돌아가 연결 정보를 바꾸세요.',
            undefined,
            assessment.evidence,
            recoveryGuide(assessment.evidence, getSettings().paths),
          );
        }
      } catch (err) {
        if (err instanceof StepError) throw err;
        throw dbStepError(classifyDbError(err), '기존 데이터 확인 실패');
      }
      await finish(
        'db_check',
        ownAttempt ? '앞서 끊긴 설치 시도를 이어서 진행합니다.' : STEP_MESSAGES.db_check.done,
      );

      // 3. 스키마 (Core 마이그레이션)
      begin('db_migrate');
      try {
        const { FileMigrationRunner } = await import('@fieldstack/core');
        await new FileMigrationRunner(db, 'core', this.deps.migrationsDir).run();
      } catch (err) {
        throw dbStepError(classifyDbError(err), '스키마 준비 실패');
      }
      await finish('db_migrate');

      // 4. 관리자 (한 트랜잭션)
      begin('admin_create');
      try {
        await createFirstAdmin(db, input.admin, attemptId);
      } catch (err) {
        if (err instanceof StepError) throw err;
        throw dbStepError(classifyDbError(err), '관리자 계정 생성 실패');
      }
      await finish('admin_create');

      // 5. 설정 저장
      begin('config_save');
      writeConfig({
        db: input.db.fromEnv
          ? { provider: input.db.provider }
          : { provider: input.db.provider, url: input.db.url, sqlitePath: input.db.sqlitePath },
        installedAt: new Date().toISOString(),
        installId: attemptId,
      });
      await finish('config_save');

      // 6. 설치 상태 저장 (이 뒤로는 "설치됨")
      begin('lock_write');
      await db.disconnect().catch(() => undefined);
      db = null;
      markInstalled(attemptId);
      clearSetupState();
      state = null;
      await finish('lock_write');

      // 7. 같은 프로세스에서 앱 모드로 전환
      begin('app_start');
      const started = await this.deps.startApp();
      if (!started.ok) {
        throw new StepError(
          started.error.code,
          `설치는 저장됐지만 앱을 시작하지 못했습니다: ${started.error.message}`,
          started.error.hint,
          started.error.detail,
        );
      }
      await finish('app_start');
      return 'done';
    } catch (err) {
      const step = this.step ?? 'db_connect';
      if (err instanceof StepError) {
        send({
          step,
          status: 'error',
          message: err.message,
          code: err.code,
          hint: err.hint,
          ...(err.detail ? { error: err.detail } : {}),
          ...(err.evidence ? { evidence: err.evidence } : {}),
          ...(err.guide ? { guide: err.guide } : {}),
        });
      } else {
        const info = classifyDbError(err);
        send({
          step,
          status: 'error',
          message: '설치 중 오류가 났습니다.',
          code: 'SETUP_FAILED',
          hint: '같은 입력으로 다시 시도하면 끝난 단계는 건너뛰고 이어서 진행합니다.',
          error: info.detail,
        });
      }
      return 'failed';
    } finally {
      if (db) await db.disconnect().catch(() => undefined);
      this.running = false;
      this.step = null;
    }
  }
}

/**
 * 첫 관리자 만들기 — 계정·화이트리스트·PIN·설치 ID를 한 트랜잭션으로.
 * 트랜잭션 안에서 계정 수를 다시 세서, 그사이 다른 설치가 관리자를 만들었으면 멈춘다.
 */
async function createFirstAdmin(
  db: DbProvider,
  admin: InstallInput['admin'],
  attemptId: string,
): Promise<void> {
  const { UserAuthService, JwtSessionManagerImpl, WhitelistServiceImpl, TotpServiceImpl, AdminPinServiceImpl } =
    await import('@fieldstack/core');

  await db.transaction(async (tx) => {
    if (tx.name === 'postgres') {
      await tx.query('SELECT pg_advisory_xact_lock($1)', [INSTALL_LOCK_KEY]);
    }
    const inspection = await inspectDatabase(tx);
    const assessment = assessDatabase(inspection, attemptId);
    if (assessment.evidence.length > 0) {
      throw new StepError(
        'EXISTING_DATA',
        '그사이 다른 설치가 관리자를 만들었거나 기존 데이터가 있어 새 관리자를 만들지 않았습니다.',
        '화면을 새로 고쳐 상태를 확인하세요.',
        undefined,
        assessment.evidence,
        recoveryGuide(assessment.evidence, getSettings().paths),
      );
    }
    if (assessment.ownAttempt) {
      // 이번 설치 시도가 앞서 만든 관리자 (앱은 아직 한 번도 열리지 않았음) → 새 입력으로 다시 만든다
      await tx.query('DELETE FROM whitelist_rules');
      await tx.query('DELETE FROM admin_pin');
      await tx.query('DELETE FROM users');
    }

    // JWT는 여기서 발급하지 않으므로 임시 값 (UserAuthService 생성에만 필요)
    const jwtManager = new JwtSessionManagerImpl(tx, 'setup-temp', 'setup-temp-refresh');
    const whitelist = new WhitelistServiceImpl(tx);
    const totp = new TotpServiceImpl(tx, 'Fieldstack');
    const userAuth = new UserAuthService(tx, jwtManager, whitelist, totp);
    const adminPin = new AdminPinServiceImpl(tx);

    await userAuth.createUser(admin.email, admin.password, false, true);
    // 관리자 이메일을 화이트리스트에 추가 (룰이 1개라도 있으면 검사함)
    await whitelist.addRule({ type: 'email', value: admin.email, enabled: true });
    await adminPin.setPin(admin.pin);
    await tx.query(
      `INSERT INTO system_settings (key, value) VALUES ('install_id', $1)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [attemptId],
    );
  });
}
