import { Router, type RequestHandler } from 'express';
import { z } from 'zod';

import type { AppServices } from '../app';
import { NewInviteSchema, type InviteLink } from '../security/invite-links';

// ── /admin/invite-links — 초대 링크 만들기·목록·취소 ──────────────────────
//
// 관리자 로그인만 필요하고 PIN은 묻지 않는다 (일반 사용자만 만들 수 있는 초대라서 — 결정 #2 바뀜 줄).
// 원문 토큰은 만들 때 답에 한 번만 나온다. 감사 로그에는 메모와 조건만 남긴다.

const IdParam = z.string().uuid();

/** 감사 로그 대상 이름 — 토큰은 넣지 않는다 */
function targetOf(invite: InviteLink): string {
  return `invite:${invite.id}${invite.note ? ` "${invite.note}"` : ''}`;
}

export function createAdminInvitesRouter(services: AppServices, guard: RequestHandler): Router {
  const router = Router();
  const { inviteLinks, userAuth, audit } = services;

  router.get('/invite-links', guard, async (_req, res) => {
    try {
      res.json({ success: true, data: { invites: await inviteLinks.list() } });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  });

  router.post('/invite-links', guard, async (req, res) => {
    const parsed = NewInviteSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        success: false,
        code: 'INVALID_INPUT',
        error: '유효 기간·사용 횟수·이메일을 확인하세요.',
      });
      return;
    }
    const input = parsed.data;
    try {
      if (input.email && (await userAuth.emailTaken(input.email))) {
        res
          .status(409)
          .json({ success: false, code: 'EMAIL_TAKEN', error: '이미 있는 계정의 이메일입니다.' });
        return;
      }
      const made = await inviteLinks.create(input, req.auth!.userId);
      await audit.recordFor(req, {
        action: 'admin.invite_link.create',
        target: targetOf(made.invite),
        detail: [
          `${input.expiresInDays}일`,
          `${input.maxUses}회`,
          input.email ? `이메일 ${input.email}` : '이메일 정하지 않음',
        ].join(', '),
      });
      res.status(201).json({ success: true, data: made });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  });

  /** 취소 — 줄은 남아 목록에 "취소됨"으로 보인다. 이 링크로 이미 만든 계정은 그대로 */
  router.delete('/invite-links/:id', guard, async (req, res) => {
    const id = IdParam.safeParse(req.params['id']);
    try {
      const invite = id.success ? await inviteLinks.find(id.data) : null;
      if (!invite) {
        res.status(404).json({ success: false, error: '없는 초대 링크입니다.' });
        return;
      }
      if (invite.status === 'active') {
        await inviteLinks.revoke(invite.id);
        await audit.recordFor(req, {
          action: 'admin.invite_link.revoke',
          target: targetOf(invite),
          detail: `쓴 횟수 ${invite.usedCount}/${invite.maxUses}`,
        });
      }
      res.json({ success: true });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  });

  return router;
}
