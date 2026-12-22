import crypto from 'node:crypto';

import type { DbProvider } from '@fieldstack/core' with { 'resolution-mode': 'import' };

import { log } from '../middleware/logger';

// ── 인앱 알림함 (단계 13) ────────────────────────────────────────
//
// - 알림은 앱 안에만 남는다. 외부 푸시·이메일은 보내지 않는다.
// - 이벤트는 먼저 registerEvent 로 등록한다 (설정 화면의 켜기/끄기 목록이 여기서 나옴).
//   audience 'admin' 이벤트는 관리자에게만 보이고, 알릴 때 지금 관리자마다 한 줄씩 넣는다.
// - 사용자가 끈 이벤트는 새로 만들지 않는다 (이미 있는 알림은 그대로).
// - dedupeKey 가 같으면 같은 사용자에게 한 번만 남는다 (예약 작업이 다시 돌거나 서버가 다시 켜져도).
// - 알림 내용에 비밀값을 넣지 않는다 — 부르는 쪽이 짧은 문장만 넘긴다 (관리자 알림은 관리자 화면에 이미 보이는 문장만).

export type NotificationAudience = 'user' | 'admin';
export type NotificationLevel = 'info' | 'ok' | 'warn' | 'error';

export interface NotificationEventDef {
  /** 예: 'backup.failed' — 소문자·숫자·점·밑줄·빼기 */
  id: string;
  audience: NotificationAudience;
  /** 'core' 또는 모듈 이름 */
  source: string;
  label: { ko: string; en: string };
  description: { ko: string; en: string };
  defaultEnabled: boolean;
}

export interface NotifyInput {
  event: string;
  title: string;
  body?: string;
  level?: NotificationLevel;
  /** 앱 안 해시 링크만 (예: '#admin/backup', '#subscription') */
  link?: string | null;
  /** 같은 사용자에게 같은 키는 한 번만 */
  dedupeKey?: string | null;
}

export interface NotificationItem {
  id: string;
  audience: NotificationAudience;
  event: string;
  level: NotificationLevel;
  title: string;
  body: string;
  link: string | null;
  source: string;
  createdAt: string;
  readAt: string | null;
}

export interface NotificationPref {
  event: string;
  audience: NotificationAudience;
  source: string;
  label: { ko: string; en: string };
  description: { ko: string; en: string };
  enabled: boolean;
  defaultEnabled: boolean;
}

export class NotificationError extends Error {
  public constructor(public readonly code: 'NOTIFICATION_UNKNOWN_EVENT' | 'NOTIFICATION_INVALID', message: string) {
    super(message);
    this.name = 'NotificationError';
  }
}

const EVENT_ID = /^[a-z0-9][a-z0-9._-]{1,63}$/;
const LEVELS: readonly NotificationLevel[] = ['info', 'ok', 'warn', 'error'];
/** 사용자마다 남기는 최대 개수 — 넘으면 오래된 읽은 알림부터 지운다 */
export const MAX_PER_USER = 500;

function cleanLink(link: string | null | undefined): string | null {
  if (!link) return null;
  // 앱 안 해시 링크만 받는다 (외부 주소·javascript: 등은 버림)
  return /^#[A-Za-z0-9/_-]{1,100}$/.test(link) ? link : null;
}

function clip(text: string, max: number): string {
  const t = text.trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

type Row = {
  id: string;
  audience: string;
  event: string;
  level: string;
  title: string;
  body: string;
  link: string | null;
  source: string;
  created_at: string;
  read_at: string | null;
};

function toItem(r: Row): NotificationItem {
  return {
    id: r.id,
    audience: r.audience === 'admin' ? 'admin' : 'user',
    event: r.event,
    level: (LEVELS as readonly string[]).includes(r.level) ? (r.level as NotificationLevel) : 'info',
    title: r.title,
    body: r.body,
    link: r.link,
    source: r.source,
    createdAt: r.created_at,
    readAt: r.read_at,
  };
}

export class NotificationService {
  private readonly events = new Map<string, NotificationEventDef>();

  public constructor(private readonly db: DbProvider, private readonly now: () => Date = () => new Date()) {}

  // ── 이벤트 등록 ─────────────────────────────────────────────

  public registerEvent(def: NotificationEventDef): void {
    if (!EVENT_ID.test(def.id)) throw new NotificationError('NOTIFICATION_INVALID', `이벤트 이름이 올바르지 않습니다: ${def.id}`);
    this.events.set(def.id, { ...def });
  }

  public unregisterSource(source: string): void {
    for (const [id, def] of this.events) if (def.source === source) this.events.delete(id);
  }

  public listEvents(): NotificationEventDef[] {
    return [...this.events.values()].sort((a, b) => a.id.localeCompare(b.id));
  }

  private eventDef(id: string): NotificationEventDef {
    const def = this.events.get(id);
    if (!def) throw new NotificationError('NOTIFICATION_UNKNOWN_EVENT', `등록되지 않은 알림 이벤트입니다: ${id}`);
    return def;
  }

  // ── 켜기/끄기 ───────────────────────────────────────────────

  private async isAdmin(userId: string): Promise<boolean> {
    const rows = await this.db.query<{ is_admin: unknown }>('SELECT is_admin FROM users WHERE id = $1', [userId]);
    return rows[0]?.is_admin === true;
  }

  /** 이 사용자가 볼 수 있는 이벤트와 켜짐 여부 (관리자 이벤트는 관리자에게만) */
  public async prefs(userId: string): Promise<NotificationPref[]> {
    const admin = await this.isAdmin(userId);
    const rows = await this.db.query<{ event: string; enabled: unknown }>(
      'SELECT event, enabled FROM notification_prefs WHERE user_id = $1',
      [userId],
    );
    const saved = new Map(rows.map((r) => [r.event, r.enabled === true]));
    return this.listEvents()
      .filter((e) => e.audience === 'user' || admin)
      .map((e) => ({
        event: e.id,
        audience: e.audience,
        source: e.source,
        label: e.label,
        description: e.description,
        defaultEnabled: e.defaultEnabled,
        enabled: saved.get(e.id) ?? e.defaultEnabled,
      }));
  }

  public async setPrefs(userId: string, changes: { event: string; enabled: boolean }[]): Promise<NotificationPref[]> {
    const admin = await this.isAdmin(userId);
    for (const c of changes) {
      const def = this.eventDef(c.event);
      if (def.audience === 'admin' && !admin) {
        throw new NotificationError('NOTIFICATION_UNKNOWN_EVENT', `등록되지 않은 알림 이벤트입니다: ${c.event}`);
      }
    }
    const at = this.now().toISOString();
    await this.db.transaction(async (tx) => {
      for (const c of changes) {
        await tx.query(
          `INSERT INTO notification_prefs (user_id, event, enabled, updated_at) VALUES ($1, $2, $3, $4)
           ON CONFLICT (user_id, event) DO UPDATE SET enabled = $3, updated_at = $4`,
          [userId, c.event, c.enabled, at],
        );
      }
    });
    return this.prefs(userId);
  }

  private async enabledFor(userId: string, def: NotificationEventDef): Promise<boolean> {
    const rows = await this.db.query<{ enabled: unknown }>(
      'SELECT enabled FROM notification_prefs WHERE user_id = $1 AND event = $2',
      [userId, def.id],
    );
    return rows.length === 0 ? def.defaultEnabled : rows[0]!.enabled === true;
  }

  // ── 알리기 ─────────────────────────────────────────────────

  /** 개인 알림. 끈 이벤트·이미 있는 dedupeKey 면 null */
  public async notifyUser(userId: string, input: NotifyInput): Promise<NotificationItem | null> {
    const def = this.eventDef(input.event);
    if (def.audience !== 'user') throw new NotificationError('NOTIFICATION_INVALID', `관리자 이벤트는 notifyAdmins 로 보냅니다: ${def.id}`);
    return this.insert(userId, def, input);
  }

  /** 관리자 알림: 지금 켜져 있는 관리자 계정마다 한 줄. 만든 개수를 돌려준다 */
  public async notifyAdmins(input: NotifyInput): Promise<number> {
    const def = this.eventDef(input.event);
    if (def.audience !== 'admin') throw new NotificationError('NOTIFICATION_INVALID', `개인 이벤트는 notifyUser 로 보냅니다: ${def.id}`);
    const admins = await this.db.query<{ id: unknown }>(
      'SELECT id FROM users WHERE is_admin = $1 AND is_active = $2',
      [true, true],
    );
    let made = 0;
    for (const a of admins) {
      if (await this.insert(String(a.id), def, input)) made += 1;
    }
    return made;
  }

  private async insert(userId: string, def: NotificationEventDef, input: NotifyInput): Promise<NotificationItem | null> {
    if (!(await this.enabledFor(userId, def))) return null;
    const level = input.level && LEVELS.includes(input.level) ? input.level : 'info';
    const row: Row = {
      id: crypto.randomUUID(),
      audience: def.audience,
      event: def.id,
      level,
      title: clip(input.title, 200),
      body: clip(input.body ?? '', 1000),
      link: cleanLink(input.link),
      source: def.source,
      created_at: this.now().toISOString(),
      read_at: null,
    };
    const dedupe = input.dedupeKey ? clip(input.dedupeKey, 200) : null;
    const inserted = await this.db.query<{ id: string }>(
      `INSERT INTO notifications (id, user_id, audience, event, level, title, body, link, source, dedupe_key, created_at, read_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, NULL)
       ON CONFLICT (user_id, dedupe_key) DO NOTHING
       RETURNING id`,
      [row.id, userId, row.audience, row.event, row.level, row.title, row.body, row.link, row.source, dedupe, row.created_at],
    );
    if (inserted.length === 0) return null;
    await this.trim(userId);
    return toItem(row);
  }

  /** 오래된 것 정리: MAX_PER_USER 를 넘으면 지운 것 → 읽은 것 → 가장 오래된 것 순으로 정말 지운다 */
  private async trim(userId: string): Promise<void> {
    const [c] = await this.db.query<{ n: unknown }>('SELECT COUNT(*) AS n FROM notifications WHERE user_id = $1', [userId]);
    const over = Number(c?.n ?? 0) - MAX_PER_USER;
    if (over <= 0) return;
    const victims = await this.db.query<{ id: string }>(
      `SELECT id FROM notifications WHERE user_id = $1
       ORDER BY CASE WHEN dismissed_at IS NOT NULL THEN 0 WHEN read_at IS NOT NULL THEN 1 ELSE 2 END, created_at ASC LIMIT $2`,
      [userId, over],
    );
    for (const v of victims) await this.db.query('DELETE FROM notifications WHERE id = $1', [v.id]);
  }

  // ── 알림함 ─────────────────────────────────────────────────

  public async list(userId: string, opts: { audience?: NotificationAudience; unreadOnly?: boolean; limit?: number } = {}): Promise<NotificationItem[]> {
    const where = ['user_id = $1', 'dismissed_at IS NULL'];
    const params: unknown[] = [userId];
    if (opts.audience) {
      params.push(opts.audience);
      where.push(`audience = $${params.length}`);
    }
    if (opts.unreadOnly) where.push('read_at IS NULL');
    params.push(Math.min(Math.max(opts.limit ?? 100, 1), MAX_PER_USER));
    const rows = await this.db.query<Row>(
      `SELECT id, audience, event, level, title, body, link, source, created_at, read_at FROM notifications
       WHERE ${where.join(' AND ')} ORDER BY created_at DESC, id DESC LIMIT $${params.length}`,
      params,
    );
    return rows.map(toItem);
  }

  public async unreadCount(userId: string): Promise<{ total: number; admin: number }> {
    const rows = await this.db.query<{ audience: string; n: unknown }>(
      'SELECT audience, COUNT(*) AS n FROM notifications WHERE user_id = $1 AND read_at IS NULL AND dismissed_at IS NULL GROUP BY audience',
      [userId],
    );
    let total = 0;
    let admin = 0;
    for (const r of rows) {
      const n = Number(r.n);
      total += n;
      if (r.audience === 'admin') admin += n;
    }
    return { total, admin };
  }

  /** 읽음 표시 (ids 가 없으면 전부). 바뀐 개수 */
  public async markRead(userId: string, ids?: string[]): Promise<number> {
    const at = this.now().toISOString();
    if (!ids) {
      const rows = await this.db.query<{ id: string }>(
        'UPDATE notifications SET read_at = $1 WHERE user_id = $2 AND read_at IS NULL AND dismissed_at IS NULL RETURNING id',
        [at, userId],
      );
      return rows.length;
    }
    let n = 0;
    for (const id of ids) {
      const rows = await this.db.query<{ id: string }>(
        'UPDATE notifications SET read_at = $1 WHERE id = $2 AND user_id = $3 AND read_at IS NULL AND dismissed_at IS NULL RETURNING id',
        [at, id, userId],
      );
      n += rows.length;
    }
    return n;
  }

  public async markUnread(userId: string, id: string): Promise<boolean> {
    const rows = await this.db.query<{ id: string }>(
      'UPDATE notifications SET read_at = NULL WHERE id = $1 AND user_id = $2 AND dismissed_at IS NULL RETURNING id',
      [id, userId],
    );
    return rows.length > 0;
  }

  /** 하나 지우기 (자기 것만). 목록에서 빼고 줄은 남김 (같은 일이 다시 알려지지 않게) */
  public async remove(userId: string, id: string): Promise<boolean> {
    const rows = await this.db.query<{ id: string }>(
      'UPDATE notifications SET dismissed_at = $1 WHERE id = $2 AND user_id = $3 AND dismissed_at IS NULL RETURNING id',
      [this.now().toISOString(), id, userId],
    );
    return rows.length > 0;
  }

  /** 여러 개 지우기: 'read' = 읽은 것만, 'all' = 전부 */
  public async clear(userId: string, which: 'read' | 'all'): Promise<number> {
    const rows = await this.db.query<{ id: string }>(
      which === 'read'
        ? 'UPDATE notifications SET dismissed_at = $1 WHERE user_id = $2 AND read_at IS NOT NULL AND dismissed_at IS NULL RETURNING id'
        : 'UPDATE notifications SET dismissed_at = $1 WHERE user_id = $2 AND dismissed_at IS NULL RETURNING id',
      [this.now().toISOString(), userId],
    );
    return rows.length;
  }

  /** 사용자를 지울 때 */
  public async removeUser(userId: string): Promise<void> {
    await this.db.query('DELETE FROM notifications WHERE user_id = $1', [userId]);
    await this.db.query('DELETE FROM notification_prefs WHERE user_id = $1', [userId]);
  }

  /** 알리다 실패해도 부르는 작업(백업·가져오기)은 멈추지 않게: 오류는 로그에만 */
  public safe<T>(what: string, fn: () => Promise<T>): Promise<T | null> {
    return fn().catch((err: unknown) => {
      log.warn('notify', `알림을 남기지 못함 (${what}): ${(err as Error).message}`);
      return null;
    });
  }
}
