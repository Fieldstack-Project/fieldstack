import { z } from 'zod';

import type { DbProvider } from '@fieldstack/core' with { 'resolution-mode': 'import' };

// ── 개인 설정 (단계 13) ──────────────────────────────────────────
//
// 언어·시간대·표시 통화·테마·고대비·첫 화면·모듈 순서를 users 표 한 곳에 둔다 (예전에는 언어만 서버, 나머지는 브라우저 localStorage).
// NULL = 아직 정하지 않음 → 화면이 기본값을 쓴다 (시간대는 이 기기 시간대, 통화 KRW, 테마 system, 첫 화면 home).
// 예전 값 옮기기: prefs_updated_at 이 NULL 인 사용자가 로그인하면 화면이 이 기기에 남은 값(테마·첫 화면)을
// 한 번 보낸다(migrate). 서버에 이미 값이 있는 칸은 바꾸지 않고, 언어는 예전부터 서버 값이 이겼으므로 서버 값을 둔다.
// 시간대·통화는 예전에 저장한 곳이 없어 옮길 값이 없다 (시간대는 NULL = 기기 시간대 그대로).

export const LANGUAGES = ['ko', 'en'] as const;
/** DEFAULT_LANGUAGE 환경변수가 없을 때의 서버 기본 언어 — users.language 열의 기본값과 같다 (브라우저 언어가 지원 언어가 아닐 때) */
export const DEFAULT_LANGUAGE: (typeof LANGUAGES)[number] = 'en';
/** 언어를 누가 정했는지: null=아직, auto=첫 로그인 때 브라우저 언어로, user=본인이 고름 */
export const LANGUAGE_SOURCES = ['auto', 'user'] as const;
/** 밝기 모드 (users.theme — 예전부터 쓰던 이름 그대로) */
export const THEMES = ['light', 'dark', 'system'] as const;
/** 테마 이름 (users.theme_name) — 색 묶음은 apps/web/src/styles/global.css */
export const THEME_NAMES = ['fieldstack', 'high-contrast'] as const;
export const STARTUP_ROUTES = ['home', 'marketplace'] as const;
/** 표시 통화 — 구독 모듈이 받는 통화와 같은 목록 */
export const CURRENCIES = ['KRW', 'USD', 'EUR', 'JPY', 'GBP'] as const;

export interface UserPrefs {
  language: (typeof LANGUAGES)[number];
  timezone: string | null;
  currency: (typeof CURRENCIES)[number] | null;
  theme: (typeof THEMES)[number] | null;
  /** 테마 이름. null 이면 기본(fieldstack) */
  themeName: (typeof THEME_NAMES)[number] | null;
  startupRoute: (typeof STARTUP_ROUTES)[number] | null;
  /** 내가 정한 모듈 순서 (모듈 이름). null 이면 기본 순서 — 목록에 적용하는 것은 orderModules */
  moduleOrder: string[] | null;
  /** 언어를 누가 정했는지 (null 이면 화면이 브라우저 언어로 한 번 맞춤 — detect-language) */
  languageSource: (typeof LANGUAGE_SOURCES)[number] | null;
  /** 개인 설정을 서버에 저장한 적이 있는지 (false 면 화면이 예전 값을 한 번 옮김) */
  saved: boolean;
}

export function isValidTimezone(tz: string): boolean {
  if (tz.length < 1 || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const Timezone = z
  .string()
  .trim()
  .refine(isValidTimezone, { message: '시간대 이름이 올바르지 않습니다 (예: Asia/Seoul, UTC).' });

/** 모듈 순서: 모듈 이름 목록. 지금 없는 모듈 이름도 받는다 (보여 줄 때 무시) */
const ModuleOrder = z
  .array(z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, { message: '모듈 이름이 올바르지 않습니다.' }))
  .max(200)
  .refine((names) => new Set(names).size === names.length, { message: '같은 모듈이 두 번 있습니다.' });

export const PrefsPatch = z
  .object({
    language: z.enum(LANGUAGES).optional(),
    timezone: Timezone.nullable().optional(),
    currency: z.enum(CURRENCIES).nullable().optional(),
    theme: z.enum(THEMES).nullable().optional(),
    themeName: z.enum(THEME_NAMES).nullable().optional(),
    startupRoute: z.enum(STARTUP_ROUTES).nullable().optional(),
    moduleOrder: ModuleOrder.nullable().optional(),
  })
  .strict();
export type PrefsPatchInput = z.infer<typeof PrefsPatch>;

/** 예전 값 옮기기: 모르는 값은 버린다 (옮기기가 로그인을 막지 않게) */
/** 첫 로그인 언어 맞추기: 브라우저가 주는 언어 목록 (navigator.languages) */
export const LanguageDetect = z.object({
  candidates: z.array(z.string().max(35)).max(20).optional(),
});

/** Accept-Language 헤더 → 언어 태그 목록 (q 값이 큰 순서, q=0 은 뺌) */
export function parseAcceptLanguage(header: string | undefined): string[] {
  if (!header) return [];
  return header
    .split(',')
    .slice(0, 20)
    .map((part, index) => {
      const [tag = '', ...params] = part.trim().split(';');
      const qParam = params.map((p) => p.trim()).find((p) => p.startsWith('q='));
      const q = qParam ? Number(qParam.slice(2)) : 1;
      return { tag: tag.trim(), q: Number.isFinite(q) ? q : 0, index };
    })
    .filter((x) => x.tag.length > 0 && x.tag !== '*' && x.q > 0)
    .sort((a, b) => b.q - a.q || a.index - b.index)
    .map((x) => x.tag);
}

/**
 * 지원 언어 고르기: 브라우저 목록(navigator.languages) → Accept-Language → 서버 기본값 순서.
 * 'ko-KR' 처럼 지역이 붙어도 앞부분(ko)으로 맞춘다.
 */
export function pickLanguage(
  candidates: readonly string[] | undefined,
  acceptLanguage: string | undefined,
  fallback: (typeof LANGUAGES)[number] = DEFAULT_LANGUAGE,
): (typeof LANGUAGES)[number] {
  const list = [...(candidates ?? []), ...parseAcceptLanguage(acceptLanguage)];
  for (const tag of list) {
    const primary = tag.trim().toLowerCase().split(/[-_]/)[0] ?? '';
    const hit = pick(LANGUAGES, primary);
    if (hit) return hit;
  }
  return fallback;
}

export const PrefsMigrate = z.object({
  theme: z.string().optional(),
  startupRoute: z.string().optional(),
});

type Row = {
  language: string | null;
  timezone: string | null;
  currency: string | null;
  theme: string | null;
  theme_name: string | null;
  startup_route: string | null;
  module_order: string | null;
  language_source: string | null;
  prefs_updated_at: string | null;
};

function pick<T extends readonly string[]>(list: T, v: string | null | undefined): T[number] | null {
  return v && (list as readonly string[]).includes(v) ? (v as T[number]) : null;
}

/** 저장된 순서 읽기. 못 읽는 값이면 정하지 않은 것으로 본다 */
function parseModuleOrder(raw: string | null | undefined): string[] | null {
  if (!raw) return null;
  try {
    const parsed = ModuleOrder.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** 모듈 목록을 이 순서로: 순서에 없는 모듈은 원래 순서대로 맨 아래, 지금 없는 모듈 이름은 무시 */
export function orderModules<T extends { name: string }>(modules: readonly T[], order: readonly string[] | null): T[] {
  if (!order) return [...modules];
  const rank = new Map(order.map((name, i) => [name, i]));
  const at = (m: T) => rank.get(m.name) ?? order.length;
  return [...modules].sort((a, b) => at(a) - at(b));
}

/** 모듈을 끄면 순서에서 뺀다 — 다시 켜면 맨 아래에 붙는다. 순서를 정하지 않은 사람은 그대로 */
export async function dropFromModuleOrder(db: DbProvider, userId: string, name: string): Promise<void> {
  const { moduleOrder } = await readPrefs(db, userId);
  if (!moduleOrder?.includes(name)) return;
  await db.query('UPDATE users SET module_order = $1 WHERE id = $2', [JSON.stringify(moduleOrder.filter((n) => n !== name)), userId]);
}

function toPrefs(r: Row | undefined): UserPrefs {
  return {
    language: pick(LANGUAGES, r?.language) ?? 'ko',
    timezone: r?.timezone && isValidTimezone(r.timezone) ? r.timezone : null,
    currency: pick(CURRENCIES, r?.currency),
    theme: pick(THEMES, r?.theme),
    themeName: pick(THEME_NAMES, r?.theme_name),
    startupRoute: pick(STARTUP_ROUTES, r?.startup_route),
    moduleOrder: parseModuleOrder(r?.module_order),
    languageSource: pick(LANGUAGE_SOURCES, r?.language_source),
    saved: Boolean(r?.prefs_updated_at),
  };
}

export async function readPrefs(db: DbProvider, userId: string): Promise<UserPrefs> {
  const [row] = await db.query<Row>(
    'SELECT language, timezone, currency, theme, theme_name, startup_route, module_order, language_source, prefs_updated_at FROM users WHERE id = $1',
    [userId],
  );
  return toPrefs(row);
}

const COLUMNS: Record<keyof PrefsPatchInput, string> = {
  language: 'language',
  timezone: 'timezone',
  currency: 'currency',
  theme: 'theme',
  themeName: 'theme_name',
  startupRoute: 'startup_route',
  moduleOrder: 'module_order',
};

export async function writePrefs(db: DbProvider, userId: string, patch: PrefsPatchInput, now = new Date()): Promise<UserPrefs> {
  const sets: string[] = [];
  const params: unknown[] = [];
  for (const key of Object.keys(COLUMNS) as (keyof PrefsPatchInput)[]) {
    const value = patch[key];
    if (value === undefined) continue;
    params.push(Array.isArray(value) ? JSON.stringify(value) : value);
    sets.push(`${COLUMNS[key]} = $${params.length}`);
  }
  // 본인이 언어를 고르면 그 뒤로는 저절로 바꾸지 않는다
  if (patch.language !== undefined) sets.push(`language_source = 'user'`);
  const at = now.toISOString();
  params.push(at);
  sets.push(`prefs_updated_at = $${params.length}`);
  params.push(at);
  sets.push(`updated_at = $${params.length}`);
  params.push(userId);
  await db.query(`UPDATE users SET ${sets.join(', ')} WHERE id = $${params.length}`, params);
  return readPrefs(db, userId);
}

/**
 * 첫 로그인 언어 맞추기: 아직 아무도 언어를 정하지 않았을 때(language_source IS NULL)만 한 번 바꾼다.
 * 본인이 고른 값('user')이나 이미 맞춘 값('auto')은 그대로. 설정 저장 표시(prefs_updated_at)는 건드리지 않는다.
 */
export async function applyDetectedLanguage(
  db: DbProvider,
  userId: string,
  language: (typeof LANGUAGES)[number],
  now = new Date(),
): Promise<UserPrefs> {
  await db.query(
    `UPDATE users SET language = $1, language_source = 'auto', updated_at = $2 WHERE id = $3 AND language_source IS NULL`,
    [language, now.toISOString(), userId],
  );
  return readPrefs(db, userId);
}

/**
 * 이 기기에 남은 예전 값을 한 번 옮긴다. 이미 옮겼거나(prefs_updated_at 있음) 서버에 값이 있는 칸은 그대로.
 * 옮긴 칸 이름을 돌려준다.
 */
export async function migrateLocalPrefs(
  db: DbProvider,
  userId: string,
  local: z.infer<typeof PrefsMigrate>,
  now = new Date(),
): Promise<{ prefs: UserPrefs; migrated: string[] }> {
  const current = await readPrefs(db, userId);
  if (current.saved) return { prefs: current, migrated: [] };
  const patch: PrefsPatchInput = {};
  const migrated: string[] = [];
  const theme = pick(THEMES, local.theme);
  if (current.theme === null && theme) {
    patch.theme = theme;
    migrated.push('theme');
  }
  const startup = pick(STARTUP_ROUTES, local.startupRoute);
  if (current.startupRoute === null && startup) {
    patch.startupRoute = startup;
    migrated.push('startupRoute');
  }
  // 옮길 것이 없어도 "옮김"으로 표시해 다음 로그인 때 다시 묻지 않는다
  const prefs = await writePrefs(db, userId, patch, now);
  return { prefs, migrated };
}
