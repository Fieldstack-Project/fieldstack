import crypto from 'node:crypto';

import type { NextFunction, Request, Response } from 'express';

// ── 설치 코드 (설치 권한 확인) ──────────────────────────────────
//
// 설치 마법사는 아직 계정이 없을 때 열리므로, 주소만 알면 누구든 첫 관리자가 될 수 있다
// (같은 LAN·Tailscale의 다른 기기, tailscale serve로 들어온 요청 등).
// 그래서 설치 모드에 들어갈 때마다 일회용 코드를 만들어 서버 콘솔(로그)에만 보여 주고,
// 설치 API는 이 코드를 아는 요청만 받는다. 서버 콘솔을 볼 수 있는 사람 = 서버 주인.
//
// FIELDSTACK_SETUP_CODE 환경변수로 미리 정할 수도 있다 (콘솔을 보기 어려운 환경·자동 설치용).

export const SETUP_CODE_ENV = 'FIELDSTACK_SETUP_CODE';
export const SETUP_CODE_HEADER = 'x-setup-code';

// 헷갈리는 글자(0/O, 1/I/L)를 뺀 31글자 × 12자리 ≈ 59비트 (추측으로 맞히기 어려움)
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 12;
const MIN_ENV_CODE_LENGTH = 8;

function normalize(code: string): string {
  return code.replace(/[\s-]/g, '').toUpperCase();
}

function generate(): string {
  const bytes = crypto.randomBytes(CODE_LENGTH);
  let out = '';
  for (let i = 0; i < CODE_LENGTH; i++) {
    out += ALPHABET[bytes[i]! % ALPHABET.length];
    if (i % 4 === 3 && i < CODE_LENGTH - 1) out += '-';
  }
  return out;
}

export class SetupCode {
  private constructor(
    private readonly value: string,
    /** 환경변수로 정한 코드인지 (그러면 로그에 값을 찍지 않는다) */
    public readonly fromEnv: boolean,
  ) {}

  /** 설치 모드에 들어갈 때마다 새로 만든다 (환경변수가 있으면 그 값). */
  public static create(env: NodeJS.ProcessEnv = process.env): SetupCode {
    const fromEnv = env[SETUP_CODE_ENV]?.trim();
    if (fromEnv) {
      if (normalize(fromEnv).length < MIN_ENV_CODE_LENGTH) {
        throw new Error(`${SETUP_CODE_ENV}는 ${MIN_ENV_CODE_LENGTH}글자 이상이어야 합니다.`);
      }
      return new SetupCode(fromEnv, true);
    }
    return new SetupCode(generate(), false);
  }

  /** 콘솔에 보여 줄 값 (환경변수로 정한 경우 값 대신 안내) */
  public display(): string {
    return this.fromEnv ? `(환경변수 ${SETUP_CODE_ENV}에 정한 값)` : this.value;
  }

  public verify(candidate: unknown): boolean {
    if (typeof candidate !== 'string' || candidate.length === 0 || candidate.length > 200) {
      return false;
    }
    const a = crypto.createHash('sha256').update(normalize(candidate)).digest();
    const b = crypto.createHash('sha256').update(normalize(this.value)).digest();
    return crypto.timingSafeEqual(a, b);
  }

  /** 설치 API 앞에 두는 검사 — 헤더 x-setup-code가 맞아야 통과 */
  public middleware() {
    return (req: Request, res: Response, next: NextFunction): void => {
      if (this.verify(req.get(SETUP_CODE_HEADER))) {
        next();
        return;
      }
      res.status(403).json({
        success: false,
        code: 'SETUP_CODE_REQUIRED',
        error: '설치 코드가 없거나 맞지 않습니다.',
        hint: '서버를 실행한 콘솔(로그)에 표시된 설치 코드를 입력하세요.',
      });
    };
  }
}
