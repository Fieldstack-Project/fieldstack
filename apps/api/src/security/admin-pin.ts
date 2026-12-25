import type { Request, Response } from 'express';
import { z } from 'zod';

import type { AdminPinServiceImpl } from '@fieldstack/core' with { 'resolution-mode': 'import' };

import type { AuditLogService } from '../audit/service';
import { requestIp, sendLocked, type AttemptLimiter } from './attempt-limiter';

// ── 관리자 PIN 규칙 (packages/core utils/validation의 ADMIN_PIN_POLICY와 같은 값) ──
//
// - 새로 정하거나 바꿀 때: 숫자 4~6자리
// - 확인할 때: 숫자 4~12자리 (예전 설치 마법사가 4~12자리를 받았으므로 그때 정한 PIN도 통하게)
// - 새 PIN의 쉬운 PIN 검사(1111·1234 등)는 core의 isEasyAdminPin 하나만 쓴다 → findEasyNewPin

export const NEW_PIN_MESSAGE = 'PIN은 숫자 4~6자리여야 합니다.';

/** 새 PIN (설치·변경) */
export const NewPinSchema = z.string().regex(/^\d{4,6}$/, NEW_PIN_MESSAGE);

/**
 * 새 PIN이 1111·1234처럼 쉬운 PIN이면 거절 문구를, 아니면 null을 준다.
 * 새로 정하거나 바꿀 때만 부른다 — PIN 확인에는 쓰지 않는다 (이미 정한 PIN은 그대로 통해야 함).
 * core는 ESM이라 여기(CommonJS)서는 동적 import로 불러온다.
 */
export async function findEasyNewPin(pin: string): Promise<string | null> {
  const { isEasyAdminPin, EASY_ADMIN_PIN_MESSAGE } = await import('@fieldstack/core');
  return isEasyAdminPin(pin) ? EASY_ADMIN_PIN_MESSAGE : null;
}

/** PIN 확인 입력 */
export const PinInputSchema = z.string().regex(/^\d{4,12}$/, 'PIN은 숫자로 입력하세요.');

/** 관리자 PIN 확인은 어느 경로로 하든 같은 대상으로 센다 */
const ADMIN_PIN_TARGET = 'admin_pin';

export interface AdminPinDeps {
  adminPin: AdminPinServiceImpl;
  attempts: AttemptLimiter;
  audit: AuditLogService;
}

/**
 * 시도 제한을 걸고 관리자 PIN을 확인한다.
 * 맞으면 true. 아니면 응답(틀림: wrongStatus, 잠금: 429)을 보내고 false.
 * DB 오류 등은 그대로 던진다 (호출한 쪽이 500으로 답함).
 * 결과(성공·틀림·잠김)는 감사 로그에 남긴다 — 세부에는 어느 요청에서 확인했는지만 (PIN 값은 넣지 않음).
 */
export async function checkAdminPin(
  deps: AdminPinDeps,
  req: Request,
  res: Response,
  pin: string,
  wrong: { status: number; error: string; code?: string },
): Promise<boolean> {
  const outcome = await deps.attempts.run('admin_pin', requestIp(req), ADMIN_PIN_TARGET, async () =>
    (await deps.adminPin.verifyPin(pin)) ? { kind: 'success', value: true } : { kind: 'failure' },
  );
  const where = `${req.method} ${req.originalUrl.split('?')[0]}`;
  const lockedNow = outcome.status === 'locked' || (outcome.status === 'failure' && Boolean(outcome.lockedForSeconds));
  await deps.audit.recordFor(req, {
    action: 'admin.pin.verify',
    result: outcome.status === 'success' ? 'success' : 'failure',
    detail: outcome.status === 'success' ? where : `${where} — ${lockedNow ? '시도 제한으로 잠김' : 'PIN 틀림'}`,
  });
  if (outcome.status === 'success') return true;
  if (outcome.status === 'locked') {
    sendLocked(res, outcome.retryAfterSeconds);
    return false;
  }
  if (outcome.status === 'failure' && outcome.lockedForSeconds) {
    sendLocked(res, outcome.lockedForSeconds);
    return false;
  }
  res.setHeader('x-admin-pin', 'invalid');
  res.status(wrong.status).json({ success: false, ...(wrong.code ? { code: wrong.code } : {}), error: wrong.error });
  return false;
}
