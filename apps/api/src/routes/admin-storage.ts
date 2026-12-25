import { Router, type Request, type RequestHandler, type Response } from 'express';
import { z } from 'zod';

import type { AppServices } from '../app';
import { log } from '../middleware/logger';
import { pinStepUp } from '../security/pin-step-up';
import { StorageError } from '../storage/service';

// ── 저장소 관리 (관리자만) ─────────────────────────────────────
//
// GET    /admin/storage                         저장소·규칙·파일 종류·최근 옮기기 작업 (비밀값 없음)
// POST   /admin/storage/backends                { kind:'nas', name, path } | { kind:'s3', name, endpoint, region, bucket, pathStyle, prefix, accessKeyId, secretAccessKey }
// PATCH  /admin/storage/backends/:id            이름·설정·키(주면 바꿈)
// DELETE /admin/storage/backends/:id            파일·규칙이 없을 때만
// POST   /admin/storage/backends/:id/test       { initialize?: NAS 표시 파일 남기기 }
// PUT    /admin/storage/rules                   { scope: '*' | '<모듈>' | '<모듈>:<종류>', backendId: string | null }
// POST   /admin/storage/moves/preview           { from, to, module?, kind? } — 아무것도 바꾸지 않음
// POST   /admin/storage/moves                   같은 값 — 작업을 시작하고 ID를 돌려줌 (뒤에서 진행)
// GET    /admin/storage/moves/:id               진행·결과
// POST   /admin/storage/moves/:id/cleanup       { dryRun?: boolean } — 전환된 작업의 원본 지우기 (확인 뒤)
// 입력한 비밀 키는 응답·오류·로그에 넣지 않는다.

const IdParam = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);
const Name = z.string().trim().min(1).max(60);
const Secret = z.string().trim().min(1).max(512);

const NasBody = z.object({ kind: z.literal('nas'), name: Name, path: z.string().trim().min(1).max(1000) });
const S3Fields = {
  endpoint: z.string().trim().min(1).max(500),
  region: z.string().trim().max(32).optional(),
  bucket: z.string().trim().min(1).max(63),
  pathStyle: z.boolean().optional(),
  prefix: z.string().trim().max(200).optional(),
};
const S3Body = z.object({ kind: z.literal('s3'), name: Name, ...S3Fields, accessKeyId: Secret, secretAccessKey: Secret });
const CreateBody = z.discriminatedUnion('kind', [NasBody, S3Body]);

const PatchBody = z.object({
  name: Name.optional(),
  path: z.string().trim().min(1).max(1000).optional(),
  endpoint: S3Fields.endpoint.optional(),
  region: S3Fields.region,
  bucket: S3Fields.bucket.optional(),
  pathStyle: S3Fields.pathStyle,
  prefix: S3Fields.prefix,
  accessKeyId: Secret.optional(),
  secretAccessKey: Secret.optional(),
});

const RuleBody = z.object({ scope: z.string().min(1).max(130), backendId: IdParam.nullable() });
const MoveBody = z.object({
  from: IdParam,
  to: IdParam,
  module: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/).nullable().optional(),
  kind: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/).nullable().optional(),
});
const MoveIdParam = z.string().regex(/^mv-[0-9a-f-]{36}$/);

/** 입력 오류: 어느 칸이 틀렸는지만 (값은 넣지 않음 — 비밀 키가 응답에 섞이지 않게) */
function badInput(res: Response, error: z.ZodError): void {
  const fields = [...new Set(error.issues.map((i) => i.path.join('.') || '(본문)'))];
  res.status(400).json({ success: false, code: 'STORAGE_INVALID', error: `입력을 확인하세요: ${fields.join(', ')}` });
}

function sendError(res: Response, err: unknown, what: string): void {
  if (err instanceof StorageError) {
    res.status(err.status).json({ success: false, code: err.code, error: err.message });
    return;
  }
  log.error('storage', `${what} 실패`, err);
  res.status(500).json({ success: false, error: `${what}에 실패했습니다. 서버 로그를 확인하세요.` });
}

export function createAdminStorageRouter(services: AppServices, adminGuard: RequestHandler): Router {
  const router = Router();
  const { storage, storageMoves, audit } = services;
  const backendTarget = async (id: string) => {
    const b = (await storage.listBackends().catch(() => [])).find((x) => x.id === id);
    return b ? `storage:${id} ${b.name}` : `storage:${id}`;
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

  const overview = async () => ({
    backends: await storage.listBackends(),
    rules: await storage.rules(),
    kinds: storage.listKinds(),
    moves: await storageMoves.list(10),
    moveRunning: storageMoves.busy,
    keySource: storage.keySource,
  });

  router.get('/storage', ...handle('저장소 목록', async (_req, res) => {
    res.json({ success: true, data: await overview() });
  }));

  router.post('/storage/backends', ...handle('저장소 추가', async (req, res) => {
    const parsed = CreateBody.safeParse(req.body);
    if (!parsed.success) return badInput(res, parsed.error);
    const b = parsed.data;
    // S3 접근 키 넣기는 PIN 확인 (연동 키와 같음)
    if (b.kind === 's3' && !(await pinStepUp(services, req, res))) return;
    const id =
      b.kind === 'nas'
        ? await storage.createBackend('nas', { name: b.name, nas: { path: b.path } })
        : await storage.createBackend('s3', {
            name: b.name,
            s3: { endpoint: b.endpoint, bucket: b.bucket, ...(b.region !== undefined ? { region: b.region } : {}), ...(b.pathStyle !== undefined ? { pathStyle: b.pathStyle } : {}), ...(b.prefix !== undefined ? { prefix: b.prefix } : {}) },
            credentials: { accessKeyId: b.accessKeyId, secretAccessKey: b.secretAccessKey },
          });
    // 추가하면서 바로 시험 (NAS는 표시 파일을 남김). 실패해도 저장소는 남고 이유가 보인다.
    const test = await storage.testBackend(id, { initialize: true });
    await audit.recordFor(req, {
      action: 'admin.storage.add',
      target: `storage:${id} ${b.name}`,
      detail: `${b.kind === 'nas' ? 'NAS' : 'S3 호환'}, 시험 ${test.ok ? '통과' : '실패'}`,
    });
    res.status(201).json({ success: true, data: { id, test, ...(await overview()) } });
  }));

  router.patch('/storage/backends/:id', ...handle('저장소 수정', async (req, res) => {
    const id = IdParam.safeParse(req.params['id']);
    const parsed = PatchBody.safeParse(req.body);
    if (!id.success) {
      res.status(404).json({ success: false, code: 'STORAGE_UNKNOWN', error: '알 수 없는 저장소입니다.' });
      return;
    }
    if (!parsed.success) return badInput(res, parsed.error);
    const p = parsed.data;
    if ((p.accessKeyId === undefined) !== (p.secretAccessKey === undefined)) {
      res.status(400).json({ success: false, code: 'STORAGE_INVALID', error: '접근 키를 바꾸려면 키 ID와 비밀 키를 함께 넣으세요.' });
      return;
    }
    if (p.accessKeyId !== undefined && !(await pinStepUp(services, req, res))) return;
    const s3Patch = {
      ...(p.endpoint !== undefined ? { endpoint: p.endpoint } : {}),
      ...(p.region !== undefined ? { region: p.region } : {}),
      ...(p.bucket !== undefined ? { bucket: p.bucket } : {}),
      ...(p.pathStyle !== undefined ? { pathStyle: p.pathStyle } : {}),
      ...(p.prefix !== undefined ? { prefix: p.prefix } : {}),
    };
    await storage.updateBackend(id.data, {
      ...(p.name !== undefined ? { name: p.name } : {}),
      ...(p.path !== undefined ? { nas: { path: p.path } } : {}),
      ...(Object.keys(s3Patch).length > 0 ? { s3: s3Patch } : {}),
      ...(p.accessKeyId && p.secretAccessKey ? { credentials: { accessKeyId: p.accessKeyId, secretAccessKey: p.secretAccessKey } } : {}),
    });
    // 키 값은 남기지 않고, 바꾼 칸 이름만
    const changed = Object.keys(p).filter((k) => k !== 'secretAccessKey' && k !== 'accessKeyId');
    if (p.accessKeyId) changed.push('접근 키');
    await audit.recordFor(req, {
      action: 'admin.storage.update',
      target: await backendTarget(id.data),
      detail: changed.length > 0 ? `바꾼 것: ${changed.join(', ')}` : null,
    });
    res.json({ success: true, data: await overview() });
  }));

  router.delete('/storage/backends/:id', ...handle('저장소 지우기', async (req, res) => {
    const id = IdParam.safeParse(req.params['id']);
    if (!id.success) {
      res.status(404).json({ success: false, code: 'STORAGE_UNKNOWN', error: '알 수 없는 저장소입니다.' });
      return;
    }
    if (!(await pinStepUp(services, req, res))) return;
    const target = await backendTarget(id.data);
    await storage.deleteBackend(id.data);
    await audit.recordFor(req, { action: 'admin.storage.remove', target });
    res.json({ success: true, data: await overview() });
  }));

  router.post('/storage/backends/:id/test', ...handle('저장소 시험', async (req, res) => {
    const id = IdParam.safeParse(req.params['id']);
    if (!id.success) {
      res.status(404).json({ success: false, code: 'STORAGE_UNKNOWN', error: '알 수 없는 저장소입니다.' });
      return;
    }
    const initialize = (req.body as { initialize?: unknown } | undefined)?.initialize === true;
    const test = await storage.testBackend(id.data, { initialize });
    res.json({ success: true, data: { test, ...(await overview()) } });
  }));

  router.put('/storage/rules', ...handle('규칙 저장', async (req, res) => {
    const parsed = RuleBody.safeParse(req.body);
    if (!parsed.success) return badInput(res, parsed.error);
    await storage.setRule(parsed.data.scope, parsed.data.backendId);
    await audit.recordFor(req, {
      action: 'admin.storage.rule',
      target: `scope:${parsed.data.scope}`,
      detail: parsed.data.backendId ? `저장소 ${parsed.data.backendId}` : '기본값으로',
    });
    res.json({ success: true, data: await overview() });
  }));

  router.post('/storage/moves/preview', ...handle('옮기기 미리보기', async (req, res) => {
    const parsed = MoveBody.safeParse(req.body);
    if (!parsed.success) return badInput(res, parsed.error);
    res.json({ success: true, data: await storageMoves.preview(parsed.data) });
  }));

  router.post('/storage/moves', ...handle('옮기기 시작', async (req, res) => {
    const parsed = MoveBody.safeParse(req.body);
    if (!parsed.success) return badInput(res, parsed.error);
    const id = await storageMoves.start(parsed.data);
    await audit.recordFor(req, { action: 'admin.storage.move', target: `move:${id}`, detail: JSON.stringify(parsed.data) });
    res.status(202).json({ success: true, data: { id, job: await storageMoves.get(id) } });
  }));

  router.get('/storage/moves/:id', ...handle('옮기기 작업 조회', async (req, res) => {
    const id = MoveIdParam.safeParse(req.params['id']);
    const job = id.success ? await storageMoves.get(id.data) : null;
    if (!job) {
      res.status(404).json({ success: false, code: 'STORAGE_UNKNOWN', error: '알 수 없는 작업입니다.' });
      return;
    }
    res.json({ success: true, data: { job, running: storageMoves.busy } });
  }));

  router.post('/storage/moves/:id/cleanup', ...handle('원본 지우기', async (req, res) => {
    const id = MoveIdParam.safeParse(req.params['id']);
    if (!id.success) {
      res.status(404).json({ success: false, code: 'STORAGE_UNKNOWN', error: '알 수 없는 작업입니다.' });
      return;
    }
    const dryRun = (req.body as { dryRun?: unknown } | undefined)?.dryRun === true;
    // 원본 파일을 지우는 것은 PIN 확인 (미리보기는 PIN 없이)
    if (!dryRun && !(await pinStepUp(services, req, res))) return;
    const out = await storageMoves.cleanupSource(id.data, { dryRun });
    if (!dryRun) await audit.recordFor(req, { action: 'admin.storage.cleanup', target: `move:${id.data}` });
    res.json({ success: true, data: { ...out, dryRun, job: await storageMoves.get(id.data) } });
  }));

  return router;
}
