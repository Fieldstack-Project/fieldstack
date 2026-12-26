import crypto from 'node:crypto';

import type { Request, Response } from 'express';

import type { DbProvider } from '@fieldstack/core' with { 'resolution-mode': 'import' };

import { log } from '../middleware/logger';

// ── 시도 횟수 제한 (로그인·TOTP·관리자 PIN) ──────────────────────
//
// 규칙
//   - 같은 대상(계정·관리자 PIN) 또는 같은 IP에서 연속 5번 틀리면 1분 잠금.
//   - 잠금이 풀린 뒤에도 성공하기 전에는 한 번만 더 틀려도 다시 잠기고, 잠금 시간이
//     1분 → 5분 → 15분 → 1시간(이후 계속 1시간)으로 늘어난다.
//   - 맞으면 그 대상·IP 기록을 지운다. 24시간 동안 틀린 적이 없으면 처음 상태로 돌아간다.
//   - 잠금 중에는 맞는 값이어도 확인하지 않고 거절한다.
//   - 기록은 DB(auth_attempts)에 남겨서 서버를 다시 켜도 잠금이 유지된다.
//   - 같은 종류의 확인은 한 프로세스 안에서 하나씩 처리해, 한꺼번에 많이 보내도 횟수를 넘지 못하게 한다.
//
// PIN·비밀번호 값은 기록하지도 로그에 찍지도 않는다. 이메일 같은 대상은 해시로만 저장한다.

export type AttemptScope = 'admin_pin' | 'login' | 'totp' | 'register' | 'invite' | 'passkey';

export interface AttemptPolicy {
  /** 처음 잠기기까지 연속 실패 횟수 */
  maxFailures: number;
  /** 잠금 시간 (ms) — n번째 잠금에 n번째 값, 끝 값을 계속 씀 */
  lockStepsMs: number[];
  /** 이 시간 동안 실패가 없으면 기록을 처음으로 (ms) */
  quietResetMs: number;
}

export const DEFAULT_ATTEMPT_POLICY: AttemptPolicy = {
  maxFailures: 5,
  lockStepsMs: [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000],
  quietResetMs: 24 * 60 * 60_000,
};

/** 확인 결과: success면 기록을 지우고, failure면 실패로 센다. neutral은 세지 않는다 (예: DB 오류). */
export type AttemptCheck<T> =
  | { kind: 'success'; value: T }
  | { kind: 'failure'; value?: T }
  | { kind: 'neutral'; value: T };

export type AttemptOutcome<T> =
  | { status: 'locked'; retryAfterSeconds: number }
  | { status: 'success'; value: T }
  | { status: 'failure'; value?: T; /** 이번 실패로 잠겼으면 남은 시간 */ lockedForSeconds?: number }
  | { status: 'neutral'; value: T };

interface AttemptRow {
  failures: number;
  lockLevel: number;
  lockedUntil: number;
  lastFailureAt: number;
}

const EMPTY_ROW: AttemptRow = { failures: 0, lockLevel: 0, lockedUntil: 0, lastFailureAt: 0 };

export interface AttemptLimiterOptions {
  policy?: AttemptPolicy;
  now?: () => number;
}

export class AttemptLimiter {
  private readonly policy: AttemptPolicy;
  private readonly now: () => number;
  private readonly queues = new Map<AttemptScope, Promise<unknown>>();

  public constructor(
    private readonly db: DbProvider,
    opts: AttemptLimiterOptions = {},
  ) {
    this.policy = opts.policy ?? DEFAULT_ATTEMPT_POLICY;
    this.now = opts.now ?? Date.now;
  }

  /**
   * 잠금을 확인한 뒤 check()를 부르고, 결과에 따라 기록을 고친다.
   * @param ip      요청 IP
   * @param target  대상 (계정 이메일, 'admin_pin' 등). 그대로 저장하지 않고 해시로 바꿔 저장한다.
   */
  public run<T>(
    scope: AttemptScope,
    ip: string,
    target: string,
    check: () => Promise<AttemptCheck<T>>,
  ): Promise<AttemptOutcome<T>> {
    // 같은 scope는 하나씩 (앞 작업이 실패해도 다음 작업은 돈다)
    const prev = this.queues.get(scope) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(() => this.runNow(scope, ip, target, check));
    this.queues.set(scope, next);
    void next.finally(() => {
      if (this.queues.get(scope) === next) this.queues.delete(scope);
    }).catch(() => undefined);
    return next;
  }

  private async runNow<T>(
    scope: AttemptScope,
    ip: string,
    target: string,
    check: () => Promise<AttemptCheck<T>>,
  ): Promise<AttemptOutcome<T>> {
    const subjects = [`ip:${ip}`, `target:${hashTarget(target)}`];
    const now = this.now();
    const rows = await Promise.all(subjects.map((s) => this.read(scope, s)));
    const lockedUntil = Math.max(...rows.map((r) => r.lockedUntil));
    if (lockedUntil > now) {
      const retryAfterSeconds = Math.max(1, Math.ceil((lockedUntil - now) / 1000));
      log.warn('auth', `잠금 중이라 확인하지 않고 거절`, { scope, ip, retryAfterSeconds });
      return { status: 'locked', retryAfterSeconds };
    }

    const result = await check();
    if (result.kind === 'neutral') return { status: 'neutral', value: result.value };
    if (result.kind === 'success') {
      if (rows.some((r) => r.failures > 0 || r.lockLevel > 0)) await this.clear(scope, subjects);
      return { status: 'success', value: result.value };
    }

    // 실패: 대상·IP 기록을 각각 늘린다
    const after = this.now();
    let lockedFor = 0;
    let failures = 0;
    for (let i = 0; i < subjects.length; i++) {
      const updated = this.nextRow(rows[i] ?? EMPTY_ROW, after);
      failures = Math.max(failures, updated.failures);
      if (updated.lockedUntil > after) lockedFor = Math.max(lockedFor, updated.lockedUntil - after);
      await this.write(scope, subjects[i]!, updated);
    }
    const lockedForSeconds = lockedFor > 0 ? Math.ceil(lockedFor / 1000) : undefined;
    if (lockedForSeconds) {
      log.warn('auth', `확인 실패 — 잠금`, { scope, ip, lockedForSeconds });
    } else {
      log.warn('auth', `확인 실패`, { scope, ip, failures });
    }
    return {
      status: 'failure',
      ...(result.value !== undefined ? { value: result.value } : {}),
      ...(lockedForSeconds ? { lockedForSeconds } : {}),
    };
  }

  /** 실패 한 번을 반영한 기록 */
  private nextRow(row: AttemptRow, now: number): AttemptRow {
    let { failures, lockLevel } = row;
    // 오래 조용했으면 처음 상태로
    if (row.lastFailureAt > 0 && now - row.lastFailureAt > this.policy.quietResetMs && row.lockedUntil <= now) {
      failures = 0;
      lockLevel = 0;
    }
    failures += 1;
    let lockedUntil = 0;
    // 처음엔 maxFailures번 틀려야 잠기고, 한 번 잠긴 뒤로는 성공하기 전까지 한 번 틀릴 때마다 다음 단계로 잠긴다
    if (lockLevel > 0 || failures >= this.policy.maxFailures) {
      lockLevel += 1;
      const steps = this.policy.lockStepsMs;
      lockedUntil = now + (steps[Math.min(lockLevel, steps.length) - 1] ?? 60_000);
      failures = 0;
    }
    return { failures, lockLevel, lockedUntil, lastFailureAt: now };
  }

  private async read(scope: AttemptScope, subject: string): Promise<AttemptRow> {
    type Row = { failures: unknown; lock_level: unknown; locked_until: unknown; last_failure_at: unknown };
    const [row] = await this.db.query<Row>(
      'SELECT failures, lock_level, locked_until, last_failure_at FROM auth_attempts WHERE scope = $1 AND subject = $2',
      [scope, subject],
    );
    if (!row) return { ...EMPTY_ROW };
    return {
      failures: Number(row.failures),
      lockLevel: Number(row.lock_level),
      lockedUntil: Number(row.locked_until),
      lastFailureAt: Number(row.last_failure_at),
    };
  }

  private async write(scope: AttemptScope, subject: string, row: AttemptRow): Promise<void> {
    await this.db.query(
      `INSERT INTO auth_attempts (scope, subject, failures, lock_level, locked_until, last_failure_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (scope, subject) DO UPDATE SET
         failures = EXCLUDED.failures,
         lock_level = EXCLUDED.lock_level,
         locked_until = EXCLUDED.locked_until,
         last_failure_at = EXCLUDED.last_failure_at`,
      [scope, subject, row.failures, row.lockLevel, row.lockedUntil, row.lastFailureAt],
    );
  }

  private async clear(scope: AttemptScope, subjects: string[]): Promise<void> {
    for (const subject of subjects) {
      await this.db.query('DELETE FROM auth_attempts WHERE scope = $1 AND subject = $2', [scope, subject]);
    }
  }
}

/** 대상 값(이메일 등)을 그대로 저장하지 않는다 — 대소문자·앞뒤 공백을 무시한 해시 */
function hashTarget(target: string): string {
  return crypto.createHash('sha256').update(target.trim().toLowerCase()).digest('hex').slice(0, 32);
}

/**
 * 요청 IP. 기본은 연결한 쪽 주소(프록시 헤더를 믿지 않음).
 * FIELDSTACK_TRUST_PROXY를 켜면 믿는 프록시에서 온 연결에 한해 X-Forwarded-For의 실제 접속 주소(Express req.ip).
 */
export function requestIp(req: Request): string {
  const raw = req.ip ?? req.socket.remoteAddress ?? 'unknown';
  return raw.startsWith('::ffff:') ? raw.slice(7) : raw;
}

/** 잠금 응답 (429). 남은 대기 시간만 알리고 그 밖의 정보는 주지 않는다. */
export function sendLocked(res: Response, retryAfterSeconds: number): void {
  res.setHeader('Retry-After', String(retryAfterSeconds));
  res.status(429).json({
    success: false,
    code: 'TOO_MANY_ATTEMPTS',
    error: `시도가 너무 많습니다. ${formatWait(retryAfterSeconds)} 뒤에 다시 시도하세요.`,
    retryAfterSeconds,
  });
}

export function formatWait(seconds: number): string {
  if (seconds < 60) return `${seconds}초`;
  const minutes = Math.ceil(seconds / 60);
  return `${minutes}분`;
}
