import crypto from 'node:crypto';

import { z } from 'zod';

import type { DbProvider } from '@fieldstack/core' with { 'resolution-mode': 'import' };

// ── 초대 링크 (결정 #28 바뀜 줄, 오너 2026-12-26 — TREK식 가입) ───────────────
//
// 관리자가 링크를 만들어 건네면, 받은 사람이 이메일·이름·비밀번호(또는 패스키)를 직접 정해 가입한다.
// 회원가입이 꺼져 있어도 된다. 가입한 사람은 늘 일반 사용자다 (관리자를 만드는 초대는 없음).
//
//   - 링크: <주소>/#invite/<토큰>. 토큰이 # 뒤에 있어 서버·프록시의 접속 기록에 남지 않는다.
//   - 토큰은 SHA-256으로만 저장하고 원문은 만들 때 한 번만 돌려준다.
//   - 사용 횟수는 가입과 같은 트랜잭션에서 하나 늘린다. 가입이 실패하면 횟수도 그대로다.
//   - 이메일을 미리 정한 초대는 계정이 하나만 나오므로 늘 1회.
//
// 관리자가 계정을 먼저 만들고 "비밀번호 설정 토큰"(30분)을 주는 길과는 다르다 (POST /admin/users).

export const MAX_INVITE_DAYS = 90;
export const MAX_INVITE_USES = 100;
const DAY_MS = 24 * 60 * 60_000;

export const NewInviteSchema = z
  .object({
    expiresInDays: z.number().int().min(1).max(MAX_INVITE_DAYS),
    maxUses: z.number().int().min(1).max(MAX_INVITE_USES),
    note: z.string().trim().max(200).default(''),
    email: z.union([z.literal(''), z.string().trim().toLowerCase().email().max(254)]).default(''),
  })
  .transform((v) => ({ ...v, maxUses: v.email ? 1 : v.maxUses }));
export type NewInvite = z.infer<typeof NewInviteSchema>;

export type InviteStatus = 'active' | 'expired' | 'used_up' | 'revoked';
export type InviteProblem = 'invalid' | Exclude<InviteStatus, 'active'>;

export interface InviteLink {
  id: string;
  note: string | null;
  /** 관리자가 미리 정한 이메일 */
  email: string | null;
  maxUses: number;
  usedCount: number;
  expiresAt: string;
  createdAt: string;
  /** 만든 관리자 (지워졌으면 null) */
  createdBy: string | null;
  status: InviteStatus;
}

export type InviteLookup = { ok: true; invite: InviteLink } | { ok: false; problem: InviteProblem };

/** 가입하는 사이에 링크가 끝났거나 이메일이 쓰였음 — 던지면 가입 트랜잭션이 되돌려진다 */
export class InviteRefused extends Error {
  public constructor(public readonly reason: InviteProblem | 'taken') {
    super(`invite refused: ${reason}`);
    this.name = 'InviteRefused';
  }
}

type InviteRow = {
  id: string;
  note: string | null;
  email: string | null;
  max_uses: number | string;
  used_count: number | string;
  expires_at: string | Date;
  revoked_at: string | Date | null;
  created_at: string | Date;
  created_by_email: string | null;
};

const SELECT = `SELECT i.id, i.note, i.email, i.max_uses, i.used_count, i.expires_at, i.revoked_at, i.created_at,
                       u.email AS created_by_email
                FROM invite_links i LEFT JOIN users u ON u.id = i.created_by`;

function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export class InviteLinkService {
  public constructor(
    private readonly db: DbProvider,
    /** 서버의 공개 주소 (PUBLIC_URL). 없으면 화면이 지금 연 주소로 링크를 만든다 */
    private readonly publicUrl: string | null,
    private readonly now: () => number = () => Date.now(),
  ) {}

  public async create(
    input: NewInvite,
    createdBy: string,
  ): Promise<{ invite: InviteLink; token: string; url: string | null }> {
    const token = crypto.randomBytes(32).toString('base64url');
    const id = crypto.randomUUID();
    const now = this.now();
    await this.db.query(
      `INSERT INTO invite_links (id, token_hash, note, email, max_uses, expires_at, created_by, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        id,
        hashToken(token),
        input.note || null,
        input.email || null,
        input.maxUses,
        new Date(now + input.expiresInDays * DAY_MS).toISOString(),
        createdBy,
        new Date(now).toISOString(),
      ],
    );
    const invite = (await this.find(id))!;
    const url = this.publicUrl ? `${this.publicUrl.replace(/\/+$/, '')}/#invite/${token}` : null;
    return { invite, token, url };
  }

  /** 새로 만든 것부터 */
  public async list(): Promise<InviteLink[]> {
    const rows = await this.db.query<InviteRow>(`${SELECT} ORDER BY i.created_at DESC, i.id`);
    return rows.map((r) => this.toLink(r));
  }

  public async find(id: string): Promise<InviteLink | null> {
    const [row] = await this.db.query<InviteRow>(`${SELECT} WHERE i.id = $1`, [id]);
    return row ? this.toLink(row) : null;
  }

  public async lookup(token: string): Promise<InviteLookup> {
    const [row] = await this.db.query<InviteRow>(`${SELECT} WHERE i.token_hash = $1`, [
      hashToken(token),
    ]);
    if (!row) return { ok: false, problem: 'invalid' };
    const invite = this.toLink(row);
    return invite.status === 'active' ? { ok: true, invite } : { ok: false, problem: invite.status };
  }

  public async revoke(id: string): Promise<void> {
    await this.db.query(
      'UPDATE invite_links SET revoked_at = $1 WHERE id = $2 AND revoked_at IS NULL',
      [new Date(this.now()).toISOString(), id],
    );
  }

  /**
   * 링크를 한 번 쓰고 계정을 만든다 (한 트랜잭션). 마지막 한 번을 두 사람이 동시에 써도 한 명만 된다.
   * 링크가 그사이 끝났거나 이미 있는 이메일이면 InviteRefused를 던지고 아무것도 남기지 않는다.
   */
  public async redeem(
    inviteId: string,
    email: string,
    createAccount: (tx: DbProvider) => Promise<string>,
  ): Promise<string> {
    return this.db.transaction(async (tx) => {
      const used = await tx.query(
        `UPDATE invite_links SET used_count = used_count + 1
         WHERE id = $1 AND revoked_at IS NULL AND used_count < max_uses RETURNING id`,
        [inviteId],
      );
      const [row] = await tx.query<InviteRow>(`${SELECT} WHERE i.id = $1`, [inviteId]);
      if (!row) throw new InviteRefused('invalid');
      if (used.length === 0) throw new InviteRefused(row.revoked_at ? 'revoked' : 'used_up');
      if (new Date(row.expires_at).getTime() <= this.now()) throw new InviteRefused('expired');
      const taken = await tx.query('SELECT id FROM users WHERE LOWER(email) = LOWER($1)', [email]);
      if (taken.length > 0) throw new InviteRefused('taken');
      return createAccount(tx);
    });
  }

  private toLink(row: InviteRow): InviteLink {
    const maxUses = Number(row.max_uses);
    const usedCount = Number(row.used_count);
    const status: InviteStatus = row.revoked_at
      ? 'revoked'
      : usedCount >= maxUses
        ? 'used_up'
        : new Date(row.expires_at).getTime() <= this.now()
          ? 'expired'
          : 'active';
    return {
      id: row.id,
      note: row.note,
      email: row.email,
      maxUses,
      usedCount,
      expiresAt: new Date(row.expires_at).toISOString(),
      createdAt: new Date(row.created_at).toISOString(),
      createdBy: row.created_by_email,
      status,
    };
  }
}
