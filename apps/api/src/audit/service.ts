import crypto from 'node:crypto';

import type { Request } from 'express';

import type { DbProvider } from '@fieldstack/core' with { 'resolution-mode': 'import' };

import type { HistoryEntry } from '../backup/service';
import { log } from '../middleware/logger';
import { requestIp } from '../security/attempt-limiter';
import { actionsInCategory, type AuditAction, type AuditCategory } from './actions';

// ── 감사 로그 (5부 F4, 단계 18) ─────────────────────────────────
//
// - 누가(사용자 id·이메일) · 무엇을(동작) · 대상 · 결과 · IP·브라우저 · 짧은 세부를 한 줄씩 남긴다.
// - 비밀번호·토큰·PIN·키 값은 넣지 않는다. 부르는 쪽이 넘기는 것은 동작 이름·대상 이름·짧은 문장뿐이다.
// - 기록이 실패해도(DB 문제 등) 원래 요청은 그대로 진행한다 — 서버 로그에만 남긴다.
// - 오래된 줄은 지운다: 기본 365일 (AUDIT_RETENTION_DAYS). 앱이 시작할 때와 기록하다가 12시간마다 한 번.
// - 백업·복원 결과는 백업 기록 파일(데이터 폴더)에서 옮겨 온다 — 복원은 DB를 통째로 바꾸므로,
//   복원 뒤 앱이 다시 시작할 때 기록 파일을 보고 빠진 줄을 채운다 (같은 기록은 한 번만).

export type AuditResult = 'success' | 'failure';

/** 오래된 감사 로그를 지우는 기준 (일) */
export const AUDIT_RETENTION_DAYS = 365;
const PRUNE_EVERY_MS = 12 * 3600 * 1000;
const MAX_DETAIL = 500;
const MAX_TARGET = 300;
const MAX_USER_AGENT = 200;
export const AUDIT_MAX_PAGE_SIZE = 100;

export interface AuditActor {
  userId: string | null;
  email: string | null;
}

export interface AuditInput {
  action: AuditAction;
  result?: AuditResult;
  /** 없으면 요청의 로그인 사용자 (recordFor) 또는 null */
  actor?: Partial<AuditActor> | null;
  target?: string | null;
  detail?: string | null;
  ip?: string | null;
  userAgent?: string | null;
  /** 같은 사건을 두 번 넣지 않을 때만 (예: 백업 기록 id) */
  id?: string;
  at?: Date;
}

export interface AuditEntry {
  id: string;
  createdAt: string;
  actorId: string | null;
  actorEmail: string | null;
  action: string;
  target: string | null;
  result: AuditResult;
  ip: string | null;
  userAgent: string | null;
  detail: string | null;
}

export interface AuditQuery {
  page?: number;
  pageSize?: number;
  /** 동작 이름 하나 */
  action?: AuditAction;
  /** 분류 (action과 함께 주면 action이 우선) */
  category?: AuditCategory;
  /** 사용자: 이메일 일부 또는 사용자 id */
  actor?: string;
  /** ISO 시각, 이 시각부터 (포함) */
  from?: string;
  /** ISO 시각, 이 시각 전까지 (포함 안 함) */
  to?: string;
  result?: AuditResult;
}

export interface AuditPage {
  items: AuditEntry[];
  total: number;
  page: number;
  pageSize: number;
}

type Row = {
  id: string;
  created_at: string;
  actor_id: string | null;
  actor_email: string | null;
  action: string;
  target: string | null;
  result: string;
  ip: string | null;
  user_agent: string | null;
  detail: string | null;
};

function clip(value: string | null | undefined, max: number): string | null {
  if (value === null || value === undefined) return null;
  const t = value.replace(/[\r\n\t]+/g, ' ').trim();
  if (!t) return null;
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

function toEntry(r: Row): AuditEntry {
  return {
    id: r.id,
    createdAt: r.created_at,
    actorId: r.actor_id,
    actorEmail: r.actor_email,
    action: r.action,
    target: r.target,
    result: r.result === 'failure' ? 'failure' : 'success',
    ip: r.ip,
    userAgent: r.user_agent,
    detail: r.detail,
  };
}

const TRIGGER_TEXT: Record<string, string> = {
  manual: '직접',
  scheduled: '예약',
  cli: '명령줄',
  'pre-restore': '복원 전 자동',
  'cli-restore': '명령줄 복원',
  'admin-restore': '관리자 화면 복원',
};

/** 요청의 IP·브라우저 정보 */
export function requestContext(req: Request): { ip: string | null; userAgent: string | null } {
  const ua = req.headers['user-agent'];
  return { ip: requestIp(req), userAgent: typeof ua === 'string' ? ua : null };
}

// 지금 앱이 쓰는 감사 로그 (복원은 앱을 멈췄다 새 서비스로 다시 시작하므로, 복원 결과는 새 서비스 쪽에 남겨야 한다)
let active: AuditLogService | null = null;

export function setActiveAudit(audit: AuditLogService | null): void {
  active = audit;
}

export function activeAudit(): AuditLogService | null {
  return active;
}

export class AuditLogService {
  private lastPrune = 0;
  /** 마지막으로 남긴 시각 (ms) — 같은 밀리초에 여러 줄을 남겨도 순서가 뒤바뀌지 않게 1ms씩 민다 */
  private lastAt = 0;

  public constructor(
    private readonly db: DbProvider,
    private readonly now: () => Date = () => new Date(),
    public readonly retentionDays: number = AUDIT_RETENTION_DAYS,
  ) {}

  /** 한 줄 남긴다. 실패해도 던지지 않는다. */
  public async record(input: AuditInput): Promise<void> {
    try {
      let atMs = input.at ? input.at.getTime() : this.now().getTime();
      if (!input.at) {
        atMs = Math.max(atMs, this.lastAt + 1);
        this.lastAt = atMs;
      }
      const at = new Date(atMs).toISOString();
      const params = [
        input.id ?? crypto.randomUUID(),
        at,
        input.actor?.userId ?? null,
        clip(input.actor?.email, 320),
        input.action,
        clip(input.target, MAX_TARGET),
        input.result ?? 'success',
        clip(input.ip, 64),
        clip(input.userAgent, MAX_USER_AGENT),
        clip(input.detail, MAX_DETAIL),
      ];
      const sql = `INSERT INTO audit_log (id, created_at, actor_id, actor_email, action, target, result, ip, user_agent, detail)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`;
      if (input.id) await this.db.query(`${sql} ON CONFLICT (id) DO NOTHING`, params);
      else await this.db.query(sql, params);
      if (this.now().getTime() - this.lastPrune > PRUNE_EVERY_MS) await this.prune();
    } catch (err) {
      log.warn('audit', `감사 로그를 남기지 못했습니다 (${input.action})`, { reason: (err as Error).message });
    }
  }

  /**
   * 요청에서 IP·브라우저와 로그인한 사람(req.auth)을 채워 남긴다.
   * input.actor를 주면 그것을 쓴다 (로그인 전 요청 — 로그인 실패·복구 등).
   */
  public async recordFor(req: Request, input: AuditInput): Promise<void> {
    let actor = input.actor ?? null;
    if (!actor && req.auth?.userId) {
      actor = { userId: req.auth.userId, email: await this.emailOf(req.auth.userId) };
    }
    await this.record({ ...requestContext(req), ...input, actor });
  }

  /** 사용자 id → 이메일 (없으면 null). 대상 이름을 만들 때도 쓴다. */
  public async emailOf(userId: string): Promise<string | null> {
    try {
      const [row] = await this.db.query<{ email: string }>('SELECT email FROM users WHERE id = $1', [userId]);
      return row?.email ?? null;
    } catch {
      return null;
    }
  }

  /** 'user:<id> <이메일>' 형태의 대상 이름 */
  public async userTarget(userId: string): Promise<string> {
    const email = await this.emailOf(userId);
    return email ? `user:${userId} ${email}` : `user:${userId}`;
  }

  // ── 읽기 ────────────────────────────────────────────────────

  public async list(q: AuditQuery = {}): Promise<AuditPage> {
    const pageSize = Math.min(Math.max(Math.trunc(q.pageSize ?? 50), 1), AUDIT_MAX_PAGE_SIZE);
    const page = Math.max(Math.trunc(q.page ?? 1), 1);
    const where: string[] = [];
    const params: unknown[] = [];
    const add = (clause: (n: string) => string, value: unknown) => {
      params.push(value);
      where.push(clause(`$${params.length}`));
    };

    if (q.action) {
      add((n) => `action = ${n}`, q.action);
    } else if (q.category) {
      const names = actionsInCategory(q.category);
      const marks = names.map((name) => {
        params.push(name);
        return `$${params.length}`;
      });
      where.push(marks.length > 0 ? `action IN (${marks.join(', ')})` : '1 = 0');
    }
    if (q.actor && q.actor.trim()) {
      const term = q.actor.trim().toLowerCase();
      params.push(`%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
      const like = `$${params.length}`;
      params.push(term);
      const exact = `$${params.length}`;
      where.push(`(LOWER(actor_email) LIKE ${like} ESCAPE '\\' OR LOWER(actor_id) = ${exact})`);
    }
    if (q.from) add((n) => `created_at >= ${n}`, new Date(q.from).toISOString());
    if (q.to) add((n) => `created_at < ${n}`, new Date(q.to).toISOString());
    if (q.result) add((n) => `result = ${n}`, q.result);

    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const [countRow] = await this.db.query<{ n: string | number }>(
      `SELECT COUNT(*) AS n FROM audit_log ${whereSql}`,
      params,
    );
    const total = Number(countRow?.n ?? 0);
    const listParams = [...params, pageSize, (page - 1) * pageSize];
    const rows = await this.db.query<Row>(
      `SELECT id, created_at, actor_id, actor_email, action, target, result, ip, user_agent, detail
       FROM audit_log ${whereSql}
       ORDER BY created_at DESC, id DESC
       LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
      listParams,
    );
    return { items: rows.map(toEntry), total, page, pageSize };
  }

  // ── 정리 ────────────────────────────────────────────────────

  /** 보관 기간이 지난 줄을 지운다. 지운 수를 돌려준다. 실패해도 던지지 않는다. */
  public async prune(): Promise<number> {
    this.lastPrune = this.now().getTime();
    try {
      const cutoff = new Date(this.now().getTime() - this.retentionDays * 24 * 3600 * 1000).toISOString();
      const [row] = await this.db.query<{ n: string | number }>(
        'SELECT COUNT(*) AS n FROM audit_log WHERE created_at < $1',
        [cutoff],
      );
      const n = Number(row?.n ?? 0);
      if (n > 0) {
        await this.db.query('DELETE FROM audit_log WHERE created_at < $1', [cutoff]);
        log.info('audit', `보관 기간(${this.retentionDays}일)이 지난 감사 로그 ${n}줄을 지웠습니다`);
      }
      return n;
    } catch (err) {
      log.warn('audit', '오래된 감사 로그를 정리하지 못했습니다', { reason: (err as Error).message });
      return 0;
    }
  }

  // ── 백업 기록 → 감사 로그 ───────────────────────────────────

  /** 백업·복원 기록 하나를 감사 로그에 옮긴다 (같은 기록은 한 번만). */
  public async recordHistory(entry: HistoryEntry): Promise<void> {
    const finished = new Date(entry.finishedAt);
    if (Number.isNaN(finished.getTime())) return;
    const parts = [TRIGGER_TEXT[entry.trigger] ?? entry.trigger];
    if (entry.error) parts.push(`[${entry.error.code}] ${entry.error.message}`);
    await this.record({
      id: `backup-history:${entry.id}`,
      at: finished,
      action: entry.type === 'restore' ? 'backup.restore' : 'backup.create',
      result: entry.status === 'ok' ? 'success' : 'failure',
      actor: entry.by ? { userId: entry.by.userId ?? null, email: entry.by.email ?? null } : null,
      target: entry.file ? `backup:${entry.file}` : null,
      detail: parts.join(' — '),
    });
  }

  /** 앱 시작 때: 보관 기간 안의 백업 기록 중 감사 로그에 없는 것을 채운다 (복원 뒤·서버가 꺼져 있던 동안). */
  public async syncHistory(entries: HistoryEntry[]): Promise<void> {
    const cutoff = this.now().getTime() - this.retentionDays * 24 * 3600 * 1000;
    for (const entry of entries) {
      const t = new Date(entry.finishedAt).getTime();
      if (Number.isNaN(t) || t < cutoff) continue;
      await this.recordHistory(entry);
    }
  }
}
