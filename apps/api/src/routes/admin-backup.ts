import fs from 'node:fs';

import { Router, type Request, type RequestHandler, type Response } from 'express';
import { z } from 'zod';

import type { AppServices } from '../app';
import { BackupBusyError } from '../backup/manager';
import { planSummaryJson, RestoreError } from '../backup/restore';
import { BackupError } from '../backup/service';
import { log } from '../middleware/logger';
import { PinInputSchema } from '../security/admin-pin';
import { pinStepUp } from '../security/pin-step-up';

// ── 백업·복원 (관리자만) ───────────────────────────────────────
//
// GET  /admin/backups                    목록·예약·보관·기록·진행 중 작업 (비밀값 없음)
// POST /admin/backups                    지금 백업 (뒤에서 시작 → 202, 화면이 GET으로 진행을 봄)
// PUT  /admin/backups/settings           { schedule:{enabled,cron,timezone}, retention:{keepLast,maxAgeDays}, includeSecretKey }
// POST /admin/backups/:name/preview      { attachments: auto|original|local } — 아무것도 바꾸지 않음
// POST /admin/backups/:name/restore      { attachments, pin?, confirm: <백업 이름> } — 복원 전 자동 백업 → 앱을 잠깐 멈추고 복원 → 다시 시작
// GET  /admin/backups/:name/download     묶음 파일 받기 (다른 환경으로 옮길 때)
//
// 관리자 PIN 확인(5분짜리 증표 X-Admin-Pin-Token 또는 본문 pin — security/pin-step-up.ts)이 필요한 것:
//   복원, 내려받기, 백업에 secret.key 넣기로 바꾸기

const NameParam = z.string().regex(/^fieldstack-backup-\d{8}-\d{6}-[0-9a-f]{4}\.tar\.gz$/);
const Attachments = z.enum(['auto', 'original', 'local']).default('auto');
const SettingsBody = z.object({
  schedule: z.object({ enabled: z.boolean(), cron: z.string().trim().min(9).max(100), timezone: z.string().trim().min(1).max(64) }),
  retention: z.object({ keepLast: z.number().int().min(1).max(1000), maxAgeDays: z.number().int().min(1).max(3650).nullable() }),
  includeSecretKey: z.boolean(),
});
const PreviewBody = z.object({ attachments: Attachments });
const RestoreBody = z.object({ attachments: Attachments, pin: PinInputSchema.optional(), confirm: z.string() });

function sendError(res: Response, err: unknown, what: string): void {
  if (err instanceof BackupBusyError) {
    res.status(409).json({ success: false, code: 'BACKUP_BUSY', error: err.message, data: { running: err.job } });
    return;
  }
  if (err instanceof BackupError) {
    res.status(err.code === 'BACKUP_INVALID' ? 400 : 500).json({ success: false, code: err.code, error: err.message, hint: err.hint });
    return;
  }
  if (err instanceof RestoreError) {
    res.status(err.code === 'RESTORE_NOT_FOUND' ? 404 : 409).json({ success: false, code: err.code, error: err.message, hint: err.hint });
    return;
  }
  log.error('backup', `${what} 실패`, err);
  res.status(500).json({ success: false, error: `${what}에 실패했습니다. 서버 로그를 확인하세요.` });
}

export function createAdminBackupRouter(services: AppServices, adminGuard: RequestHandler): Router {
  const router = Router();
  const { backups, audit } = services;

  /** 백업 기록에 남길 "누가" (감사 로그가 기록 파일에서 옮겨 감) */
  const who = async (req: Request) => {
    const userId = req.auth?.userId ?? null;
    return { userId, email: userId ? await audit.emailOf(userId) : null };
  };

  const handle = (what: string, fn: (req: Request, res: Response) => Promise<void>): RequestHandler[] => [
    adminGuard,
    async (req, res) => {
      try {
        await fn(req, res);
      } catch (err) {
        sendError(res, err, what);
      }
    },
  ];

  const overview = () => ({
    dir: backups.backupDir,
    settings: backups.settings(),
    nextRun: backups.nextRun(),
    running: backups.running,
    list: backups.list().map((b) => ({ name: b.name, sizeBytes: b.sizeBytes, modifiedAt: b.modifiedAt, sidecar: b.sidecar })),
    history: backups.history().slice(0, 30),
    lastSuccess: backups.lastSuccess(),
    lastAttempt: backups.lastAttempt(),
    keySource: services.secretBox.source,
  });

  router.get('/backups', ...handle('백업 목록', async (_req, res) => {
    res.json({ success: true, data: overview() });
  }));

  router.post('/backups', ...handle('백업', async (req, res) => {
    // 결과(성공·실패)는 백업 기록에서 감사 로그로 옮겨진다 (backup.create)
    const running = backups.startBackup('manual', await who(req));
    res.status(202).json({ success: true, data: { ...overview(), running } });
  }));

  router.put('/backups/settings', ...handle('백업 설정', async (req, res) => {
    const parsed = SettingsBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, code: 'BACKUP_INVALID', error: `입력을 확인하세요: ${[...new Set(parsed.error.issues.map((i) => i.path.join('.')))].join(', ')}` });
      return;
    }
    // 백업에 secret.key(외부 API 키·S3 키를 푸는 열쇠)를 넣기로 바꾸는 것은 PIN 확인
    if (parsed.data.includeSecretKey && !backups.settings().includeSecretKey && !(await pinStepUp(services, req, res))) return;
    backups.updateSettings(parsed.data);
    const s = parsed.data;
    await audit.recordFor(req, {
      action: 'backup.settings',
      detail: `예약 ${s.schedule.enabled ? `켬 (${s.schedule.cron}, ${s.schedule.timezone})` : '끔'}, 최근 ${s.retention.keepLast}개 보관${s.retention.maxAgeDays ? `·${s.retention.maxAgeDays}일` : ''}, secret.key ${s.includeSecretKey ? '포함' : '제외'}`,
    });
    res.json({ success: true, data: overview() });
  }));

  router.post('/backups/:name/preview', ...handle('복원 미리보기', async (req, res) => {
    const name = NameParam.safeParse(req.params['name']);
    const body = PreviewBody.safeParse(req.body ?? {});
    if (!name.success || !body.success) {
      res.status(400).json({ success: false, code: 'BACKUP_INVALID', error: '백업 이름이나 입력이 올바르지 않습니다.' });
      return;
    }
    const plan = await backups.preview(name.data, body.data.attachments);
    res.json({ success: true, data: planSummaryJson(plan) });
  }));

  router.post('/backups/:name/restore', ...handle('복원', async (req, res) => {
    const name = NameParam.safeParse(req.params['name']);
    const body = RestoreBody.safeParse(req.body ?? {});
    if (!name.success || !body.success) {
      res.status(400).json({ success: false, code: 'BACKUP_INVALID', error: '백업 이름·PIN·확인 문구를 확인하세요.' });
      return;
    }
    if (body.data.confirm !== name.data) {
      res.status(400).json({ success: false, code: 'RESTORE_CONFIRM', error: '확인 칸에 백업 파일 이름을 그대로 넣으세요.' });
      return;
    }
    if (!(await pinStepUp(services, req, res))) return;
    // 결과는 백업 기록에서 감사 로그로 옮겨진다 (backup.restore — 복원 뒤 앱이 다시 시작할 때도 채움)
    const { plan, done } = await backups.startRestore(name.data, body.data.attachments, await who(req));
    if (plan.blocked) {
      await done;
      res.status(409).json({ success: false, code: 'RESTORE_BLOCKED', error: '미리보기에서 막힌 항목이 있어 복원하지 않았습니다.', data: planSummaryJson(plan) });
      return;
    }
    void done.catch(() => undefined);
    res.status(202).json({
      success: true,
      data: {
        started: true,
        plan: planSummaryJson(plan),
        note: '복원 전 자동 백업 → 앱을 잠깐 멈추고 복원 → 다시 시작합니다. 끝나면 다시 로그인하세요 (결과는 백업 화면의 기록).',
      },
    });
  }));

  router.get('/backups/:name/download', ...handle('백업 받기', async (req, res) => {
    const name = NameParam.safeParse(req.params['name']);
    const file = name.success ? backups.resolve(name.data) : null;
    if (!file || !name.success) {
      res.status(404).json({ success: false, code: 'RESTORE_NOT_FOUND', error: '백업 파일을 찾지 못했습니다.' });
      return;
    }
    // 백업 묶음에는 모든 데이터가 들어 있다 → PIN 확인 (증표 헤더)
    if (!(await pinStepUp(services, req, res))) return;
    await audit.recordFor(req, { action: 'backup.download', target: `backup:${name.data}` });
    const st = fs.statSync(file);
    res.setHeader('Content-Type', 'application/gzip');
    res.setHeader('Content-Length', String(st.size));
    res.setHeader('Content-Disposition', `attachment; filename="${name.data}"`);
    res.setHeader('Cache-Control', 'no-store');
    fs.createReadStream(file).pipe(res);
  }));

  return router;
}
