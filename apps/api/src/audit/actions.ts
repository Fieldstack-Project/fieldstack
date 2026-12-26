// ── 감사 로그 동작 목록 ─────────────────────────────────────────
//
// 기록하는 동작은 모두 여기 적는다. 관리자 화면의 거르기 목록·이름도 여기서 나온다 (GET /admin/audit/actions).
// 이름 규칙: '<분류>.<대상>.<동작>' (소문자·점·밑줄).

export type AuditCategory = 'auth' | 'account' | 'pin' | 'users' | 'settings' | 'backup' | 'share';

export const AUDIT_CATEGORIES: Record<AuditCategory, string> = {
  auth: '로그인·로그아웃',
  account: '비밀번호·2단계 인증·패스키·싱글 사인온 연결·세션',
  pin: '관리자 PIN',
  users: '사용자·초대 링크',
  settings: '모듈·저장소·터널·연동·초기화',
  backup: '백업·복원',
  share: '공유 링크',
};

export interface AuditActionDef {
  label: string;
  category: AuditCategory;
}

export const AUDIT_ACTIONS = {
  // 로그인
  'auth.login': { label: '로그인', category: 'auth' },
  'auth.login.passkey': { label: '패스키 로그인', category: 'auth' },
  'auth.login.oidc': { label: '싱글 사인온 로그인', category: 'auth' },
  'auth.logout': { label: '로그아웃', category: 'auth' },
  'auth.register': { label: '회원가입', category: 'auth' },
  // 계정
  'account.password.change': { label: '비밀번호 변경', category: 'account' },
  'account.recovery.issue': { label: '비밀번호 설정(복구) 토큰 발급', category: 'account' },
  'account.recovery.use': { label: '비밀번호 설정(복구) 토큰 사용', category: 'account' },
  'account.sessions.revoke': { label: '다른 기기 로그인 끊기', category: 'account' },
  'account.totp.enable': { label: '2단계 인증(TOTP) 등록', category: 'account' },
  'passkey.register': { label: '패스키 등록', category: 'account' },
  'passkey.rename': { label: '패스키 이름 바꾸기', category: 'account' },
  'passkey.delete': { label: '패스키 지우기', category: 'account' },
  'passkey.confirm': { label: '패스키·싱글 사인온 연결을 바꾸기 전 본인 확인', category: 'account' },
  'oidc.link': { label: '싱글 사인온 계정 연결', category: 'account' },
  'oidc.unlink': { label: '싱글 사인온 연결 해제', category: 'account' },
  'account.reset.local': { label: '서버 셸에서 관리자 재설정 (Mode 1)', category: 'account' },
  // 관리자 PIN
  'admin.pin.verify': { label: '관리자 PIN 확인', category: 'pin' },
  'admin.pin.change': { label: '관리자 PIN 변경', category: 'pin' },
  'admin.pin.setup': { label: '관리자 PIN 새로 정하기 (지운 뒤)', category: 'pin' },
  // 보안 탭
  'admin.security.update': { label: '보안 설정 (로그인·가입·2단계 인증 요구)', category: 'settings' },
  // 사용자·초대 링크
  'admin.user.create': { label: '사용자 만들기', category: 'users' },
  'admin.user.invite': { label: '비밀번호 설정 토큰 다시 발급', category: 'users' },
  'admin.user.active': { label: '사용자 켜기·끄기', category: 'users' },
  'admin.user.role': { label: '관리자 권한 변경', category: 'users' },
  'admin.user.passkeys_reset': { label: '사용자의 패스키 모두 지우기', category: 'users' },
  'admin.user.oidc_reset': { label: '사용자의 싱글 사인온 연결 지우기', category: 'users' },
  'admin.user.delete': { label: '사용자 지우기', category: 'users' },
  'admin.invite_link.create': { label: '초대 링크 만들기', category: 'users' },
  'admin.invite_link.revoke': { label: '초대 링크 취소', category: 'users' },
  // 모듈·저장소·터널·연동·초기화
  'admin.module.install': { label: '모듈 설치', category: 'settings' },
  'admin.module.reload': { label: '모듈 다시 읽기', category: 'settings' },
  'module.toggle': { label: '내 모듈 켜기·끄기', category: 'settings' },
  'admin.storage.add': { label: '저장소 추가', category: 'settings' },
  'admin.storage.update': { label: '저장소 수정', category: 'settings' },
  'admin.storage.remove': { label: '저장소 지우기', category: 'settings' },
  'admin.storage.rule': { label: '저장소 규칙 저장', category: 'settings' },
  'admin.storage.move': { label: '저장소 파일 옮기기 시작', category: 'settings' },
  'admin.storage.cleanup': { label: '옮긴 뒤 원본 지우기', category: 'settings' },
  'admin.tunnel.start': { label: '터널 시작', category: 'settings' },
  'admin.tunnel.stop': { label: '터널 중지', category: 'settings' },
  'admin.tunnel.config': { label: '터널 설정', category: 'settings' },
  'admin.integration.update': { label: '외부 API 한도·멈춤 변경', category: 'settings' },
  'admin.integration.key_set': { label: '외부 API 키 넣기', category: 'settings' },
  'admin.integration.key_remove': { label: '외부 API 키 지우기', category: 'settings' },
  'admin.reset.partial': { label: '부분 초기화', category: 'settings' },
  'admin.share.settings': { label: '공유 링크 기능 켜기·끄기', category: 'share' },
  // 백업·복원
  'backup.create': { label: '백업', category: 'backup' },
  'backup.restore': { label: '복원', category: 'backup' },
  'backup.settings': { label: '백업 설정', category: 'backup' },
  'backup.download': { label: '백업 파일 받기', category: 'backup' },
  // 공유 링크
  'share.create': { label: '공유 링크 만들기', category: 'share' },
  'share.revoke': { label: '공유 링크 지우기', category: 'share' },
} as const satisfies Record<string, AuditActionDef>;

export type AuditAction = keyof typeof AUDIT_ACTIONS;

export function isAuditAction(value: string): value is AuditAction {
  return Object.prototype.hasOwnProperty.call(AUDIT_ACTIONS, value);
}

export function isAuditCategory(value: string): value is AuditCategory {
  return Object.prototype.hasOwnProperty.call(AUDIT_CATEGORIES, value);
}

/** 분류에 든 동작 이름들 */
export function actionsInCategory(category: AuditCategory): AuditAction[] {
  return (Object.keys(AUDIT_ACTIONS) as AuditAction[]).filter((a) => AUDIT_ACTIONS[a].category === category);
}
