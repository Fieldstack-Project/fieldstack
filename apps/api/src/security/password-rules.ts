import type { Response } from 'express';
import { z } from 'zod';

// ── 새 비밀번호 검사 ─────────────────────────────────────────────
//
// 규칙은 packages/core utils/validation의 validatePassword 한 곳에만 있다 (화면도 같은 함수를 씀).
// 서버는 비밀번호를 정하는 모든 곳에서 이것을 부른다:
//   - POST /setup/complete           설치 마법사 관리자 만들기
//   - POST /auth/password/change     비밀번호 변경 (첫 로그인 임시 비밀번호 변경 포함)
//   - POST /auth/password/recovery/confirm  비밀번호 설정(복구) 토큰으로 새 비밀번호
//   - POST /auth/register, /auth/invite/register  스스로 가입·초대 링크로 가입
// 이미 있는 계정의 비밀번호는 로그인 때 검사하지 않는다 (다음에 바꿀 때부터 새 규칙).

/**
 * 새 비밀번호 입력 칸 — 형식(문자열)만 보고, 규칙은 rejectWeakPassword가 본다.
 * 지나치게 긴 본문만 여기서 막는다 (규칙의 최대 128자보다 넉넉하게, 거절 이유를 코드로 돌려주려고).
 */
export const NewPasswordSchema = z.string().max(4096);

/**
 * 규칙에 맞지 않으면 400 `WEAK_PASSWORD`(거절 이유 코드 `problems`)를 보내고 true를 돌려준다.
 * core는 ESM이라 여기(CommonJS)서는 동적 import로 불러온다.
 */
export async function rejectWeakPassword(res: Response, password: string): Promise<boolean> {
  const { validatePassword } = await import('@fieldstack/core');
  const result = validatePassword(password);
  if (result.valid) return false;
  res.status(400).json({
    success: false,
    code: 'WEAK_PASSWORD',
    problems: result.problems,
    error: `비밀번호 규칙에 맞지 않습니다: ${result.errors.join(' ')}`,
  });
  return true;
}
