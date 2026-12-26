export type LogLevel = 'info' | 'warn' | 'error' | 'success';

// 운영에서는 ANSI 색상을 제거하고, 개발 환경에서만 색상을 적용한다.
const IS_COLOR_ENABLED = process.env['NODE_ENV'] !== 'production';

const LOG_COLORS = IS_COLOR_ENABLED
  ? {
      reset: '\x1b[0m',
      dim: '\x1b[2m',
      green: '\x1b[32m',
      yellow: '\x1b[33m',
      red: '\x1b[31m',
      cyan: '\x1b[36m',
      blue: '\x1b[34m',
      gray: '\x1b[90m',
    }
  : {
      reset: '',
      dim: '',
      green: '',
      yellow: '',
      red: '',
      cyan: '',
      blue: '',
      gray: '',
    };

export { LOG_COLORS };

// 모든 API 로그가 동일한 밀리초 타임스탬프를 사용하도록 통일.
// 시각은 서버 시간대(TZ, 없으면 이 컴퓨터의 시간대)로 적는다.
export function logTimestamp(at: Date = new Date()): string {
  const p = (n: number, len = 2) => String(n).padStart(len, '0');
  const date = `${at.getFullYear()}-${p(at.getMonth() + 1)}-${p(at.getDate())}`;
  return `${date} ${p(at.getHours())}:${p(at.getMinutes())}:${p(at.getSeconds())}.${p(at.getMilliseconds(), 3)}`;
}

/**
 * LOG_LEVEL(error·warn·info·debug)에 따라 남길 로그인지. success는 info와 같다.
 * settings.ts가 다듬은 값을 process.env에 넣어 둔다 (core의 logging.ts도 같은 값을 봄).
 */
export function logEnabled(level: 'debug' | LogLevel): boolean {
  const order = ['error', 'warn', 'info', 'debug'];
  const limit = order.indexOf(process.env['LOG_LEVEL']?.trim().toLowerCase() ?? '');
  return order.indexOf(level === 'success' ? 'info' : level) <= (limit === -1 ? 2 : limit);
}

function tagColor(level: LogLevel): string {
  if (level === 'warn') return LOG_COLORS.yellow;
  if (level === 'error') return LOG_COLORS.red;
  if (level === 'success') return LOG_COLORS.green;
  return LOG_COLORS.cyan;
}

function messageColor(level: LogLevel): string {
  if (level === 'warn') return LOG_COLORS.yellow;
  if (level === 'error') return LOG_COLORS.red;
  if (level === 'success') return LOG_COLORS.green;
  return '';
}

export function formatLogLine(tag: string, message: string, level: LogLevel = 'info'): string {
  // 목표 포맷: "YYYY-MM-DD HH:mm:ss.SSS [tag] message"
  // 태그/메시지 색상은 level에 따라 선택적으로 적용한다.
  const tagStyled = `${tagColor(level)}[${tag}]${LOG_COLORS.reset}`;
  const msgColor = messageColor(level);
  const messageStyled = msgColor.length > 0
    ? `${msgColor}${message}${LOG_COLORS.reset}`
    : message;
  return `${LOG_COLORS.gray}${logTimestamp()}${LOG_COLORS.reset} ${tagStyled} ${messageStyled}`;
}
