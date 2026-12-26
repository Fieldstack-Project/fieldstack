/* eslint-disable no-console -- 명령줄 도구라 결과를 콘솔에 쓴다 */
import fs from 'node:fs';

import type { DbProvider } from '@fieldstack/core' with { 'resolution-mode': 'import' };

import type { Settings } from '../config/settings';
import { connectFromSettings } from './backup-commands';
import { LocalResetError, runLocalAdminReset } from './mode1-local-reset';

// ── fieldstack reset-admin (Mode 1) ─────────────────────────────────
//
// 설정·DB 위치는 서버가 켜질 때와 같은 방법(loadSettings — 환경변수 > 설정 파일 > 기본값, 예전 위치 포함)으로 찾는다.
// 서버가 돌고 있어도 된다 (끊은 로그인은 서버가 다음 요청에서 막는다).

export interface ResetAdminCliOptions {
  settings: Settings;
  email?: string;
  clearPin: boolean;
  clearPasskeys?: boolean;
  /** 시험용: DB 연결을 바꿔 끼움 */
  connect?: (settings: Settings) => Promise<DbProvider>;
}

/** 설치한 데이터인지 (데이터 폴더의 installed.lock, 또는 아직 옮기지 않은 예전 위치의 installed.lock) */
export function isInstalled(settings: Settings): boolean {
  const p = settings.paths;
  return fs.existsSync(p.lockFile) || (!p.legacyRetired && fs.existsSync(p.legacy.lockFile));
}

export async function runResetAdminCommand(o: ResetAdminCliOptions): Promise<number> {
  const { settings } = o;
  console.log('Fieldstack 관리자 재설정 (Mode 1 — 서버 셸에서만)');
  console.log(`  데이터 폴더: ${settings.paths.root}${settings.dataDir.source === 'default' ? ' (기본값)' : ''}`);
  if (!isInstalled(settings)) {
    console.error('설치하지 않은 데이터입니다 (installed.lock 없음). 아무것도 바꾸지 않았습니다.');
    console.error('  예전 설치(프로그램 폴더 안에 installed.lock)라면 --from <그 폴더>를 붙이세요.');
    return 1;
  }
  console.log(`  DB: ${settings.dbProvider.value === 'postgres' ? 'PostgreSQL' : `SQLite (${settings.sqlitePath.value})`}`);
  console.log('');

  let db: DbProvider | null = null;
  try {
    db = await (o.connect ?? connectFromSettings)(settings);
    const r = await runLocalAdminReset(db, {
      clearPin: o.clearPin,
      clearPasskeys: o.clearPasskeys ?? false,
      ...(o.email ? { email: o.email } : {}),
    });
    const host = settings.host.value === '0.0.0.0' || settings.host.value === '::' ? '127.0.0.1' : settings.host.value;
    console.log(`대상: ${r.email}${r.isAdmin ? ' (관리자)' : ''}`);
    console.log(`  로그인 ${r.revokedSessions}개를 끊었습니다.`);
    if (r.reactivated) console.log('  비활성 계정이라 다시 켰습니다.');
    if (r.pinCleared) console.log('  관리자 PIN을 지웠습니다 — 로그인한 뒤 중요한 동작을 할 때 새 PIN을 정합니다.');
    if (r.passwordLoginEnabled) console.log('  꺼져 있던 비밀번호 로그인을 다시 켰습니다 (모든 사용자에게 적용 — 보안 탭에서 다시 끌 수 있음).');
    if (r.oidcTrustDisabled)
      console.log('  "싱글 사인온을 2단계 인증으로 인정"을 껐습니다 (새 비밀번호로 들어갈 수 있게 — 모든 사용자에게 적용, 보안 탭에서 다시 켤 수 있음).');
    if (r.passkeysCleared > 0) console.log(`  이 계정의 패스키 ${r.passkeysCleared}개를 지웠습니다.`);
    else if (r.passkeysLeft > 0) console.log(`  이 계정의 패스키 ${r.passkeysLeft}개는 그대로 두었습니다 (지우려면 --clear-passkeys).`);
    if (r.needsPasskey) {
      console.log('  주의: 2단계 인증 요구가 켜져 있어 새 비밀번호만으로는 들어갈 수 없고 패스키로 로그인해야 합니다.');
      console.log('        패스키를 쓸 수 없으면 --clear-passkeys를 붙여 다시 실행하세요.');
    }
    console.log(r.auditRecorded ? '  감사 로그에 남겼습니다 (account.reset.local).' : '  주의: 감사 로그 표가 아직 없어 남기지 못했습니다 (새 버전 서버를 한 번 켜면 생김).');
    console.log('');
    console.log(`비밀번호 설정 토큰 (${r.expiresInMinutes}분 동안 한 번만 쓸 수 있음 · 다시 보여 주지 않음 · 다른 곳에 저장하지 마세요):`);
    console.log('');
    console.log(`  ${r.token}`);
    console.log('');
    console.log('다음 순서:');
    console.log(`  1) 서버를 켜고 로그인 화면에서 "비밀번호를 잊으셨나요?"를 누릅니다 (예: http://${host}:${settings.port.value}/#forgot-password)`);
    console.log('  2) "비밀번호 설정 토큰 사용"을 고르고 위 토큰과 새 비밀번호를 넣습니다. 지금 비밀번호는 토큰을 쓸 때까지 그대로입니다.');
    if (r.pinCleared) console.log('  3) 새 비밀번호로 로그인 → 관리자 화면에서 중요한 동작을 하면 "새 PIN 정하기" 창이 뜹니다.');
    return 0;
  } catch (err) {
    if (err instanceof LocalResetError) {
      console.error(`멈췄습니다: ${err.message}`);
      for (const c of err.candidates) console.error(`  - ${c}`);
      console.error('아무것도 바꾸지 않았습니다.');
      return 2;
    }
    console.error(`재설정하지 못했습니다: ${(err as Error).message}`);
    console.error('DB가 켜져 있는지, 데이터 폴더(FIELDSTACK_DATA_DIR)·--from이 맞는지 확인하세요.');
    return 1;
  } finally {
    if (db) await db.disconnect().catch(() => undefined);
  }
}
