import type { DbProvider } from '@fieldstack/core' with { 'resolution-mode': 'import' };

import { log } from '../middleware/logger';
import { sanitizeErrorMessage } from '../setup/db-errors';
import { keyHint, type SecretBox, type SecretKeySource } from './secret-box';

// ── 외부 API 연동 관리 ─────────────────────────────────────────
//
// Core와 모듈이 외부 API를 부를 때 이 서비스를 거친다 (services.integrations.call).
//   - 관리자가 멈춘 연동, 키가 필요한데 없는 연동, 이번 기간 한도를 넘긴 연동은 요청을 보내지 않고
//     IntegrationBlockedError를 던진다 — 그 연동만 멈추고 앱의 나머지는 그대로.
//   - 보낸 요청·실패·막힌 요청을 날짜(UTC)별로 센다. 이 수는 Fieldstack이 센 값이고
//     제공자의 청구 수치와 다를 수 있다 (제공자 화면에서 따로 확인).
//   - 마지막 결과(정상·오류)와 오류 내용(비밀값 가림)을 남긴다.
// 키는 SecretBox로 암호화해 DB에 넣고, 화면·API에는 끝자리 모양(key_hint)만 보인다.

export type KeyMode = 'none' | 'optional' | 'required';
export type LimitPeriod = 'day' | 'month';

export interface IntegrationDefinition {
  /** 소문자·숫자·-·_ (예: frankfurter) */
  id: string;
  name: string;
  /** 무엇을 주는지 짧은 한 줄 */
  description: string;
  /** 이름 옆 (i)에 보일 자세한 설명 (키를 어디서 받는지, 무엇을 밖으로 보내는지) */
  help?: string;
  /**
   * 다른 연동의 카드 안에서 켜고 끄는 연동이면 그 연동의 id. 화면에 따로 나오지 않고,
   * 같은 값을 가진 연동은 스위치 하나로 함께 켜고 끈다 (멈춤은 연동마다 따로 저장).
   */
  within?: string;
  /** 누가 쓰는지 (예: "Core 환율 변환") */
  usedBy: string;
  /** 제공자 주소 (화면에 링크로) */
  homepage?: string;
  keyMode: KeyMode;
  /** 한도 기본값 (관리자가 정하기 전) — 없으면 한도 없음 */
  defaultLimit?: { count: number; period: LimitPeriod };
  /** "연결 확인" 버튼이 보낼 가벼운 요청 (요청 수에 들어감) */
  check?: (ctx: IntegrationCallContext) => Promise<void>;
}

export interface IntegrationCallContext {
  /** 저장된 API 키 (없으면 null) */
  key: string | null;
}

export type BlockReason = 'INTEGRATION_PAUSED' | 'INTEGRATION_LIMIT' | 'INTEGRATION_KEY_MISSING' | 'INTEGRATION_KEY_UNREADABLE';

export class IntegrationBlockedError extends Error {
  public constructor(
    public readonly code: BlockReason | 'INTEGRATION_UNKNOWN',
    public readonly integrationId: string,
    message: string,
  ) {
    super(message);
    this.name = 'IntegrationBlockedError';
  }
}

export type IntegrationState = 'ok' | 'error' | 'limited' | 'paused' | 'no_key' | 'key_unreadable' | 'unused';

export interface IntegrationStatus {
  id: string;
  name: string;
  description: string;
  help: string | null;
  within: string | null;
  usedBy: string;
  homepage: string | null;
  keyMode: KeyMode;
  key: { set: boolean; hint: string | null; updatedAt: string | null; readable: boolean };
  paused: boolean;
  limit: { count: number | null; period: LimitPeriod; isDefault: boolean };
  /** 이번 기간(한도 기준)에 Fieldstack이 센 수 */
  usage: { periodStart: string; requests: number; failures: number; blocked: number; today: number };
  state: IntegrationState;
  lastStatus: string | null;
  lastError: string | null;
  lastCheckedAt: string | null;
  lastSuccessAt: string | null;
  canCheck: boolean;
}

type Row = {
  id: string;
  paused: boolean | number;
  key_ciphertext: string | null;
  key_hint: string | null;
  key_updated_at: string | null;
  limit_count: number | string | null;
  limit_period: string;
  last_status: string | null;
  last_error: string | null;
  last_checked_at: string | null;
  last_success_at: string | null;
};

const ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const MAX_KEY_LENGTH = 4096;

function utcDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function periodStart(period: LimitPeriod, now: Date): string {
  return period === 'day' ? utcDay(now) : `${now.toISOString().slice(0, 7)}-01`;
}

function num(v: unknown): number {
  const n = typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : typeof v === 'bigint' ? Number(v) : 0;
  return Number.isFinite(n) ? n : 0;
}

/** 오류 메시지에서 비밀값을 지운다: 키 값 그대로, URL 비밀번호, key·token·secret 같은 쿼리 값 */
export function redactSecrets(message: string, secrets: (string | null | undefined)[]): string {
  let out = sanitizeErrorMessage(message);
  for (const s of secrets) {
    if (s && s.length >= 4) out = out.split(s).join('***');
  }
  out = out.replace(/([?&](?:api[_-]?key|key|token|access_token|secret|apikey|app_id|appid)=)[^&\s'"]+/gi, '$1***');
  return out.slice(0, 500);
}

export class IntegrationService {
  private readonly defs = new Map<string, IntegrationDefinition>();

  public constructor(
    private readonly db: DbProvider,
    private readonly secrets: SecretBox,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** 연동 등록 (Core·모듈이 시작할 때). 같은 id로 다시 부르면 정의를 바꾼다. */
  public register(def: IntegrationDefinition): void {
    if (!ID_RE.test(def.id)) throw new Error(`invalid integration id: "${def.id}"`);
    this.defs.set(def.id, def);
  }

  public unregister(id: string): void {
    this.defs.delete(id);
  }

  /** 이 연동이 API 키를 쓰는지 (안 쓰면 키 넣기·지우기를 PIN 확인 전에 거절) */
  public usesKey(id: string): boolean {
    return this.def(id).keyMode !== 'none';
  }

  public has(id: string): boolean {
    return this.defs.has(id);
  }

  /** 스위치 하나로 함께 켜고 끄는 연동들 (자기 자신 포함) */
  public switchedWith(id: string): string[] {
    const { within } = this.def(id);
    return within === undefined ? [id] : [...this.defs.values()].filter((d) => d.within === within).map((d) => d.id);
  }

  public get keySource(): SecretKeySource {
    return this.secrets.source;
  }

  private def(id: string): IntegrationDefinition {
    const def = this.defs.get(id);
    if (!def) throw new IntegrationBlockedError('INTEGRATION_UNKNOWN', id, `알 수 없는 연동입니다: ${id}`);
    return def;
  }

  private async row(id: string): Promise<Row | null> {
    const rows = await this.db.query<Row>('SELECT * FROM integrations WHERE id = $1', [id]);
    return rows[0] ?? null;
  }

  private async ensureRow(id: string): Promise<void> {
    await this.db.query(
      `INSERT INTO integrations (id, paused, limit_period, updated_at) VALUES ($1, $2, $3, $4)
       ON CONFLICT (id) DO NOTHING`,
      [id, false, this.defs.get(id)?.defaultLimit?.period ?? 'month', this.now().toISOString()],
    );
  }

  private limitOf(def: IntegrationDefinition, row: Row | null): { count: number | null; period: LimitPeriod; isDefault: boolean } {
    const period: LimitPeriod = row?.limit_period === 'day' ? 'day' : row?.limit_period === 'month' ? 'month' : def.defaultLimit?.period ?? 'month';
    // limit_count: NULL = 아직 안 정함(기본값), -1 = 관리자가 "한도 없음"으로 정함, 0 이상 = 한도
    if (row && row.limit_count !== null && row.limit_count !== undefined) {
      const n = num(row.limit_count);
      return { count: n < 0 ? null : n, period, isDefault: false };
    }
    return { count: def.defaultLimit?.count ?? null, period, isDefault: true };
  }

  private async usageSince(id: string, from: string): Promise<{ requests: number; failures: number; blocked: number }> {
    const rows = await this.db.query<{ r: unknown; f: unknown; b: unknown }>(
      `SELECT COALESCE(SUM(requests), 0) AS r, COALESCE(SUM(failures), 0) AS f, COALESCE(SUM(blocked), 0) AS b
         FROM integration_usage WHERE integration_id = $1 AND day >= $2`,
      [id, from],
    );
    const r = rows[0];
    return { requests: num(r?.r), failures: num(r?.f), blocked: num(r?.b) };
  }

  private async bump(id: string, field: 'requests' | 'failures' | 'blocked'): Promise<void> {
    const day = utcDay(this.now());
    await this.db.query(
      `INSERT INTO integration_usage (integration_id, day, ${field}) VALUES ($1, $2, 1)
       ON CONFLICT (integration_id, day) DO UPDATE SET ${field} = integration_usage.${field} + 1`,
      [id, day],
    );
  }

  private async setLast(id: string, status: IntegrationState, error: string | null, success: boolean): Promise<void> {
    const at = this.now().toISOString();
    if (success) {
      await this.db.query(
        'UPDATE integrations SET last_status = $1, last_error = NULL, last_checked_at = $2, last_success_at = $2 WHERE id = $3',
        [status, at, id],
      );
    } else {
      await this.db.query('UPDATE integrations SET last_status = $1, last_error = $2, last_checked_at = $3 WHERE id = $4', [
        status,
        error,
        at,
        id,
      ]);
    }
  }

  /**
   * 외부 API 요청 하나. 멈춤·키 없음·한도 초과면 보내지 않고 IntegrationBlockedError.
   * fn이 던진 오류는 그대로 다시 던지되, 기록에는 비밀값을 가린 메시지만 남긴다.
   */
  public async call<T>(id: string, fn: (ctx: IntegrationCallContext) => Promise<T>): Promise<T> {
    const def = this.def(id);
    await this.ensureRow(id);
    const row = await this.row(id);

    let key: string | null = null;
    if (row?.key_ciphertext) {
      key = this.secrets.decrypt(row.key_ciphertext);
      if (key === null && def.keyMode !== 'none') {
        await this.bump(id, 'blocked');
        await this.setLast(id, 'key_unreadable', '저장된 키를 풀지 못했습니다 (암호화 키가 바뀜). 키를 다시 입력하세요.', false);
        throw new IntegrationBlockedError('INTEGRATION_KEY_UNREADABLE', id, `${def.name}: 저장한 API 키를 읽지 못했습니다. 관리자 화면에서 키를 다시 입력하세요.`);
      }
    }
    if (row && (row.paused === true || row.paused === 1)) {
      await this.bump(id, 'blocked');
      throw new IntegrationBlockedError('INTEGRATION_PAUSED', id, `${def.name} 연동은 관리자가 멈췄습니다.`);
    }
    if (def.keyMode === 'required' && !key) {
      await this.bump(id, 'blocked');
      await this.setLast(id, 'no_key', 'API 키가 없습니다.', false);
      throw new IntegrationBlockedError('INTEGRATION_KEY_MISSING', id, `${def.name}: API 키가 없습니다. 관리자 화면에서 키를 입력하세요.`);
    }
    const limit = this.limitOf(def, row);
    if (limit.count !== null) {
      const used = await this.usageSince(id, periodStart(limit.period, this.now()));
      if (used.requests >= limit.count) {
        await this.bump(id, 'blocked');
        await this.setLast(id, 'limited', `한도(${limit.period === 'day' ? '하루' : '한 달'} ${limit.count}회)에 닿아 멈췄습니다.`, false);
        throw new IntegrationBlockedError(
          'INTEGRATION_LIMIT',
          id,
          `${def.name}: ${limit.period === 'day' ? '오늘' : '이번 달'} 요청 한도(${limit.count}회)에 닿아 이 연동만 멈췄습니다. 관리자 화면에서 한도를 바꾸거나 다음 기간을 기다리세요.`,
        );
      }
    }

    await this.bump(id, 'requests');
    try {
      const result = await fn({ key });
      await this.setLast(id, 'ok', null, true);
      return result;
    } catch (err) {
      const message = redactSecrets(err instanceof Error ? err.message : String(err), [key]);
      await this.bump(id, 'failures').catch(() => undefined);
      await this.setLast(id, 'error', message, false).catch(() => undefined);
      log.warn('integrations', `${id} 요청 실패: ${message}`);
      throw err;
    }
  }

  /** "연결 확인": 정의의 check를 call로 보낸다 (요청 수에 들어감) */
  public async check(id: string): Promise<{ ok: boolean; error?: string; code?: string }> {
    const def = this.def(id);
    if (!def.check) return { ok: false, error: '이 연동은 연결 확인을 지원하지 않습니다.' };
    try {
      await this.call(id, (ctx) => def.check!(ctx));
      return { ok: true };
    } catch (err) {
      if (err instanceof IntegrationBlockedError) return { ok: false, code: err.code, error: err.message };
      const row = await this.row(id);
      return { ok: false, error: row?.last_error ?? '연결하지 못했습니다.' };
    }
  }

  public async setKey(id: string, key: string | null): Promise<void> {
    const def = this.def(id);
    if (def.keyMode === 'none') throw new Error(`${def.name}은 API 키를 쓰지 않습니다.`);
    await this.ensureRow(id);
    const at = this.now().toISOString();
    if (key === null) {
      await this.db.query(
        'UPDATE integrations SET key_ciphertext = NULL, key_hint = NULL, key_updated_at = $1, updated_at = $1 WHERE id = $2',
        [at, id],
      );
      log.info('integrations', `${id}: API 키를 지움`);
      return;
    }
    const trimmed = key.trim();
    await this.db.query(
      `UPDATE integrations SET key_ciphertext = $1, key_hint = $2, key_updated_at = $3, updated_at = $3,
         last_status = CASE WHEN last_status IN ('no_key', 'key_unreadable') THEN NULL ELSE last_status END
       WHERE id = $4`,
      [this.secrets.encrypt(trimmed), keyHint(trimmed), at, id],
    );
    log.info('integrations', `${id}: API 키를 바꿈 (값은 기록하지 않음)`);
  }

  /** 관리자 설정: 멈춤, 한도(null = 한도 없음), 기간 */
  public async update(id: string, patch: { paused?: boolean; limit?: number | null; period?: LimitPeriod }): Promise<void> {
    this.def(id);
    await this.ensureRow(id);
    const at = this.now().toISOString();
    if (patch.paused !== undefined) {
      await this.db.query('UPDATE integrations SET paused = $1, updated_at = $2 WHERE id = $3', [patch.paused, at, id]);
      log.info('integrations', `${id}: ${patch.paused ? '멈춤' : '다시 켬'}`);
    }
    if (patch.limit !== undefined) {
      // -1 = 관리자가 "한도 없음"으로 정함 (NULL = 아직 안 정함 → 기본값)
      await this.db.query('UPDATE integrations SET limit_count = $1, updated_at = $2 WHERE id = $3', [
        patch.limit === null ? -1 : patch.limit,
        at,
        id,
      ]);
    }
    if (patch.period !== undefined) {
      await this.db.query('UPDATE integrations SET limit_period = $1, updated_at = $2 WHERE id = $3', [patch.period, at, id]);
    }
    if (patch.limit !== undefined || patch.period !== undefined) {
      // 한도를 늘렸으면 "한도 초과" 표시를 지움 (다음 요청에서 다시 판단)
      await this.db.query("UPDATE integrations SET last_status = NULL WHERE id = $1 AND last_status = 'limited'", [id]);
    }
  }

  public async list(): Promise<IntegrationStatus[]> {
    const out: IntegrationStatus[] = [];
    for (const def of this.defs.values()) out.push(await this.status(def.id));
    return out;
  }

  public async status(id: string): Promise<IntegrationStatus> {
    const def = this.def(id);
    const row = await this.row(id);
    const now = this.now();
    const limit = this.limitOf(def, row);
    const start = periodStart(limit.period, now);
    const used = await this.usageSince(id, start);
    const today = await this.usageSince(id, utcDay(now));
    const keySet = Boolean(row?.key_ciphertext);
    const keyReadable = keySet ? this.secrets.decrypt(row!.key_ciphertext!) !== null : true;
    const paused = row?.paused === true || row?.paused === 1;

    let state: IntegrationState;
    if (paused) state = 'paused';
    else if (def.keyMode !== 'none' && keySet && !keyReadable) state = 'key_unreadable';
    else if (def.keyMode === 'required' && !keySet) state = 'no_key';
    else if (limit.count !== null && used.requests >= limit.count) state = 'limited';
    else if (row?.last_status === 'error') state = 'error';
    else if (row?.last_status === 'ok') state = 'ok';
    else state = 'unused';

    return {
      id: def.id,
      name: def.name,
      description: def.description,
      help: def.help ?? null,
      within: def.within ?? null,
      usedBy: def.usedBy,
      homepage: def.homepage ?? null,
      keyMode: def.keyMode,
      key: { set: keySet, hint: row?.key_hint ?? null, updatedAt: row?.key_updated_at ?? null, readable: keyReadable },
      paused,
      limit,
      usage: { periodStart: start, ...used, today: today.requests },
      state,
      lastStatus: row?.last_status ?? null,
      lastError: row?.last_error ?? null,
      lastCheckedAt: row?.last_checked_at ?? null,
      lastSuccessAt: row?.last_success_at ?? null,
      canCheck: typeof def.check === 'function',
    };
  }
}
