import { maskSecret } from '../config/settings';

// ── DB 오류 구분 ────────────────────────────────────────────────
//
// 설치 마법사와 앱 시작에서 DB 오류를 "새 설치가 필요하다"로 착각하지 않도록,
// 오류를 종류별로 나누고 사용자에게 보여 줄 안내를 붙인다.
// 메시지에는 연결 문자열의 비밀번호가 들어가지 않게 가린다.

export type DbErrorCode =
  | 'DB_UNREACHABLE' // DB 서버에 닿지 않음 (꺼짐·주소 틀림·네트워크)
  | 'DB_AUTH' // 사용자 이름·비밀번호 틀림
  | 'DB_NOT_FOUND' // 데이터베이스가 없음
  | 'DB_PERMISSION' // 권한 없음 (테이블 만들기·읽기, SQLite 파일 쓰기)
  | 'DB_CORRUPT' // SQLite 파일이 DB가 아니거나 손상됨
  | 'DB_ERROR'; // 그 밖의 DB 오류

export interface DbErrorInfo {
  code: DbErrorCode;
  /** 사용자에게 보여 줄 짧은 설명 */
  message: string;
  /** 무엇을 하면 되는지 */
  hint: string;
  /** 원래 오류 메시지 (비밀번호 가림) */
  detail: string;
  /** 시간이 지나면 저절로 나을 수 있는 오류인지 (자동 재시도 대상) */
  retryable: boolean;
}

const UNREACHABLE_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ECONNRESET',
  'EPIPE',
  '57P01', // admin_shutdown
  '57P02', // crash_shutdown
  '57P03', // cannot_connect_now (시작 중)
  '53300', // too_many_connections
]);

function errorCode(err: unknown): string | undefined {
  let cur: unknown = err;
  // DbConnectionError → cause(원래 pg 오류) 순서로 code를 찾는다.
  for (let i = 0; i < 4 && cur; i++) {
    const code = (cur as { code?: unknown }).code;
    if (typeof code === 'string' && code.length > 0) return code;
    cur = (cur as { cause?: unknown }).cause;
  }
  return undefined;
}

/** 오류 메시지 안의 URL(연결 문자열)의 비밀번호를 가린다. */
export function sanitizeErrorMessage(message: string): string {
  return message.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s'"]+/gi, (url) => maskSecret(url));
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function classifyDbError(err: unknown): DbErrorInfo {
  const code = errorCode(err);
  const raw = messageOf(err);
  const detail = sanitizeErrorMessage(raw);

  if (code === '28P01' || code === '28000') {
    return {
      code: 'DB_AUTH',
      message: 'DB 사용자 이름이나 비밀번호가 맞지 않습니다.',
      hint: '연결 주소의 사용자 이름·비밀번호를 확인하세요.',
      detail,
      retryable: false,
    };
  }
  if (code === '3D000') {
    return {
      code: 'DB_NOT_FOUND',
      message: '지정한 데이터베이스가 없습니다.',
      hint: '연결 주소의 데이터베이스 이름을 확인하거나, DB 서버에서 먼저 만드세요.',
      detail,
      retryable: false,
    };
  }
  if (
    code === '42501' ||
    code === 'EACCES' ||
    code === 'EPERM' ||
    code === 'EROFS' ||
    code === 'SQLITE_CANTOPEN' ||
    code === 'SQLITE_READONLY' ||
    code === 'SQLITE_PERM' ||
    code === 'SQLITE_AUTH'
  ) {
    return {
      code: 'DB_PERMISSION',
      message: 'DB에 접근할 권한이 없습니다.',
      hint:
        'PostgreSQL이면 이 사용자에게 테이블을 만들고 읽고 쓸 권한이 있는지, SQLite면 파일과 폴더에 쓸 수 있는지 확인하세요.',
      detail,
      retryable: false,
    };
  }
  if (code === 'SQLITE_CORRUPT' || code === 'SQLITE_NOTADB') {
    return {
      code: 'DB_CORRUPT',
      message: 'SQLite 파일이 손상됐거나 DB 파일이 아닙니다.',
      hint: '파일을 지우지 말고 백업한 뒤, 경로가 맞는지 확인하세요.',
      detail,
      retryable: false,
    };
  }
  if (
    (code !== undefined && UNREACHABLE_CODES.has(code)) ||
    /Could not connect to PostgreSQL after max retries|Connection terminated|timeout/i.test(raw)
  ) {
    return {
      code: 'DB_UNREACHABLE',
      message: 'DB 서버에 연결할 수 없습니다.',
      hint: 'DB가 켜져 있는지, 주소·포트가 맞는지 확인하세요. DB가 다시 켜지면 저절로 이어집니다.',
      detail,
      retryable: true,
    };
  }
  return {
    code: 'DB_ERROR',
    message: 'DB 작업 중 오류가 났습니다.',
    hint: '아래 자세한 내용을 확인하세요. 같은 오류가 계속되면 DB 상태와 서버 로그를 확인하세요.',
    detail,
    retryable: true,
  };
}

/** 테이블이 없어서 난 오류인지 (기존 데이터 확인용) */
export function isMissingTableError(err: unknown): boolean {
  const code = errorCode(err);
  if (code === '42P01') return true; // PostgreSQL undefined_table
  return /no such table/i.test(messageOf(err));
}
