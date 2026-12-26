// core 패키지(DB/마이그레이션) 공통 로그 포맷터.
// API 레이어와 동일하게 "timestamp [tag] message" 형태를 사용한다.
// 시각은 서버 시간대(TZ, 없으면 이 컴퓨터의 시간대)로 적는다.
export function logTimestamp(at: Date = new Date()): string {
  const p = (n: number, len = 2) => String(n).padStart(len, '0');
  const date = `${at.getFullYear()}-${p(at.getMonth() + 1)}-${p(at.getDate())}`;
  return `${date} ${p(at.getHours())}:${p(at.getMinutes())}:${p(at.getSeconds())}.${p(at.getMilliseconds(), 3)}`;
}

/** LOG_LEVEL(error·warn·info·debug)에 따라 남길 로그인지. success는 info와 같다 */
export function logEnabled(level: 'debug' | LogLevel): boolean {
  const order = ['error', 'warn', 'info', 'debug'];
  const limit = order.indexOf(process.env['LOG_LEVEL']?.trim().toLowerCase() ?? '');
  return order.indexOf(level === 'success' ? 'info' : level) <= (limit === -1 ? 2 : limit);
}

// 운영에서는 무색, 개발에서는 ANSI 색상으로 가독성 향상.
const IS_COLOR_ENABLED = process.env['NODE_ENV'] !== 'production';

const LOG_COLORS = IS_COLOR_ENABLED
  ? {
      reset: '\x1b[0m',
      green: '\x1b[32m',
      yellow: '\x1b[33m',
      red: '\x1b[31m',
      cyan: '\x1b[36m',
      gray: '\x1b[90m',
    }
  : {
      reset: '',
      green: '',
      yellow: '',
      red: '',
      cyan: '',
      gray: '',
    };

type LogLevel = 'info' | 'warn' | 'error' | 'success';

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
  const tagStyled = `${tagColor(level)}[${tag}]${LOG_COLORS.reset}`;
  const msgColor = messageColor(level);
  const messageStyled = msgColor.length > 0
    ? `${msgColor}${message}${LOG_COLORS.reset}`
    : message;
  return `${LOG_COLORS.gray}${logTimestamp()}${LOG_COLORS.reset} ${tagStyled} ${messageStyled}`;
}

// DB/provider 코드에서 직접 console.*를 쓰지 않고
// 공통 진입점(coreLog)만 사용하도록 래핑한다.
export const coreLog = {
  info(tag: string, message: string): void {
    if (logEnabled('info')) console.log(formatLogLine(tag, message, 'info'));
  },
  warn(tag: string, message: string): void {
    if (logEnabled('warn')) console.warn(formatLogLine(tag, message, 'warn'));
  },
  error(tag: string, message: string): void {
    console.error(formatLogLine(tag, message, 'error'));
  },
  success(tag: string, message: string): void {
    if (logEnabled('success')) console.log(formatLogLine(tag, message, 'success'));
  },
};
