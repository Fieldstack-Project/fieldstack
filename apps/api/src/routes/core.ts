import { Router } from 'express';
import { z } from 'zod';

import type { AppServices } from '../app';
import { getSettings } from '../config/settings';
import { convertAmount, getLatestRate, getRateForDate } from '../exchange-rate/service';
import { IntegrationBlockedError } from '../integrations/service';
import { requireAdmin } from '../middleware/require-admin';
import { requireAuth } from '../middleware/require-auth';
import { ModuleRegistry, reloadModules } from '../module-registry';
import { resolveModulesDir } from '../modules-dir';
import {
  applyDetectedLanguage,
  dropFromModuleOrder,
  LanguageDetect,
  migrateLocalPrefs,
  orderModules,
  pickLanguage,
  PrefsMigrate,
  PrefsPatch,
  readPrefs,
  writePrefs,
} from '../user-prefs';

// 모듈 폴더: 빌드본은 dist/modules, 개발은 저장소 루트 modules/ (modules-dir.ts)
const MODULES_DIR = resolveModulesDir();

/** 외부 API 연동이 멈춤·한도 초과로 막혔을 때: 그 연동만 멈춘 것임을 알린다 (그 밖은 500) */
function sendRateError(res: import('express').Response, err: unknown): void {
  if (err instanceof IntegrationBlockedError) {
    res.status(err.code === 'INTEGRATION_LIMIT' ? 429 : 503).json({ success: false, code: err.code, error: err.message });
    return;
  }
  res.status(500).json({ success: false, error: (err as Error).message });
}

// ── 라우터 팩토리 ──────────────────────────────────────────────

export function createCoreRouter(services: AppServices, opts: { modulesDir?: string } = {}): Router {
  const router = Router();
  const modulesDir = opts.modulesDir ?? MODULES_DIR;
  const auth = requireAuth(services.jwtManager);
  // 서버 전체에 영향을 주는 모듈 작업(다시 읽기·설치)은 관리자만. 자기 모듈 켜기/끄기는 로그인만.
  const adminGuard = requireAdmin(services.jwtManager, services.userAuth);

  /**
   * GET /core/modules — 현재 등록된 모듈 목록 반환 (읽기 전용, 로그인만 필요)
   *
   * 레지스트리에 실제로 로드된 모듈만 반환한다.
   * 설치는 됐지만 비활성화(enabled: false)된 모듈은 포함되지 않는다.
   */
  router.get('/modules', auth, (_req, res) => {
    const registry = ModuleRegistry.getInstance();
    const modules = registry.list().map((record) => ({
      name: record.name,
      basePath: record.basePath,
      version: record.manifest.version,
      dependencies: record.manifest.dependencies,
    }));
    res.json({ success: true, data: { modules } });
  });

  /**
   * POST /core/modules/reload — modules/ 디렉터리 재스캔 후 레지스트리 갱신 (관리자만)
   *
   * - 새로 추가된 모듈(module.json enabled: true): 레지스트리에 등록
   * - 삭제되거나 disabled된 모듈: 레지스트리에서 해제
   * - 이미 등록된 모듈: 변경 없음 (라우터 코드 핫리로드는 서버 재시작 필요)
   */
  router.post('/modules/reload', adminGuard, async (req, res) => {
    try {
      const { added, removed } = await reloadModules(modulesDir, services);
      await services.audit.recordFor(req, {
        action: 'admin.module.reload',
        detail: `추가 ${added.length > 0 ? added.join(', ') : '없음'} / 해제 ${removed.length > 0 ? removed.join(', ') : '없음'}`,
      });
      res.json({
        success: true,
        data: {
          added,
          removed,
          message: `모듈 갱신 완료. 추가: ${added.length}개, 해제: ${removed.length}개`,
        },
      });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  });

  // ── 유저별 모듈 활성화 API ─────────────────────────────────────

  /**
   * GET /core/modules/me — 현재 유저의 모듈 활성화 목록 반환
   *
   * user_modules 테이블에서 현재 유저의 레코드를 반환한다.
   * 레지스트리에 등록된 모듈 중 유저 레코드가 없는 항목은 기본 활성(enabled: true)으로 간주한다.
   * 순서는 이 사람이 정한 순서(개인 설정 moduleOrder) — 사이드바·홈·설정이 이 순서를 그대로 쓴다.
   */
  router.get('/modules/me', auth, async (req, res) => {
    try {
      type Row = { module_name: string; enabled: boolean };
      const rows = await services.db.query<Row>(
        'SELECT module_name, enabled FROM user_modules WHERE user_id = $1',
        [req.auth!.userId],
      );

      // 레지스트리 목록과 조합해 전체 모듈 상태를 반환
      const registry = ModuleRegistry.getInstance();
      const registryModules = registry.list();
      const userMap = new Map(rows.map((r) => [r.module_name, r.enabled]));

      const result = registryModules.map((mod) => ({
        name: mod.name,
        displayName: mod.manifest.displayName,
        description: mod.manifest.description,
        basePath: mod.basePath,
        version: mod.manifest.version,
        icon: mod.manifest.icon,
        // user_modules 레코드 없으면 기본 활성
        enabled: userMap.has(mod.name) ? userMap.get(mod.name) : true,
      }));

      const { moduleOrder } = await readPrefs(services.db, req.auth!.userId);
      res.json({ success: true, data: { modules: orderModules(result, moduleOrder) } });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  });

  /**
   * PATCH /core/modules/:name/toggle — 현재 유저의 모듈 활성화/비활성화 전환
   */
  router.patch('/modules/:name/toggle', auth, async (req, res) => {
    const name = String(req.params['name']);

    try {
      // 레지스트리에 등록된 모듈인지 확인
      const registry = ModuleRegistry.getInstance();
      const exists = registry.list().some((m) => m.name === name);
      if (!exists) {
        res.status(404).json({ success: false, error: `모듈 '${name}'이 레지스트리에 없습니다.` });
        return;
      }

      type Row = { enabled: boolean };
      const [current] = await services.db.query<Row>(
        'SELECT enabled FROM user_modules WHERE user_id = $1 AND module_name = $2',
        [req.auth!.userId, name],
      );

      // 레코드 없으면 기본 활성 → 비활성으로 삽입
      const newEnabled = current ? !current.enabled : false;

      await services.db.query(
        `INSERT INTO user_modules (user_id, module_name, enabled)
         VALUES ($1, $2, $3)
         ON CONFLICT (user_id, module_name) DO UPDATE SET enabled = $3`,
        [req.auth!.userId, name, newEnabled],
      );
      if (!newEnabled) await dropFromModuleOrder(services.db, req.auth!.userId, name);

      await services.audit.recordFor(req, { action: 'module.toggle', target: `module:${name}`, detail: newEnabled ? '켬' : '끔' });
      res.json({ success: true, data: { name, enabled: newEnabled } });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  });

  /**
   * POST /core/modules/:name/install — 모듈 설치 (관리자만 — 모든 사용자에게 모듈을 다시 읽어 등록함)
   *
   * 레지스트리에 모듈을 등록하고 설치한 유저의 user_modules 레코드를 생성한다.
   * 현재는 modules/ 디렉터리에 이미 파일이 있어야 한다 (마켓플레이스 다운로드 미구현).
   */
  router.post('/modules/:name/install', adminGuard, async (req, res) => {
    const { name } = z.object({ name: z.string().min(1) }).parse(req.params);

    try {
      const { added } = await reloadModules(modulesDir, services);
      const wasAdded = added.includes(name);

      if (!wasAdded) {
        // 이미 등록돼 있거나 파일이 없는 경우
        const registry = ModuleRegistry.getInstance();
        const alreadyExists = registry.list().some((m) => m.name === name);
        if (!alreadyExists) {
          res.status(404).json({
            success: false,
            error: `모듈 '${name}' 파일을 찾을 수 없습니다.`,
          });
          return;
        }
      }

      const { getDb } = await import('@fieldstack/core');
      const database = await getDb();

      // 설치한 유저의 레코드 생성 (이미 있으면 enabled: true로 업데이트)
      await database.query(
        `INSERT INTO user_modules (user_id, module_name, enabled)
         VALUES ($1, $2, TRUE)
         ON CONFLICT (user_id, module_name) DO UPDATE SET enabled = TRUE`,
        [req.auth!.userId, name],
      );

      await services.audit.recordFor(req, {
        action: 'admin.module.install',
        target: `module:${name}`,
        detail: wasAdded ? '새로 등록' : '이미 등록됨 — 내 모듈 켬',
      });
      res.json({ success: true, data: { name, installed: true } });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  });

  // ── 유저 설정 API (개인 설정 — 언어·시간대·표시 통화·테마·첫 화면·모듈 순서) ─────────

  /**
   * GET /core/users/me/settings — 현재 유저의 개인 설정
   * { language, timezone(null=기기 시간대), currency(null=KRW), theme(밝기 모드, null=system), themeName(null=fieldstack), startupRoute(null=home), moduleOrder(null=기본 순서), saved }
   */
  router.get('/users/me/settings', auth, async (req, res) => {
    try {
      res.json({ success: true, data: await readPrefs(services.db, req.auth!.userId) });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  });

  /**
   * PATCH /core/users/me/settings — 바꿀 칸만 보냄
   * Body: { language?, timezone?(IANA 또는 null), currency?(KRW·USD·EUR·JPY·GBP 또는 null), theme?(light·dark·system), themeName?(fieldstack·high-contrast 또는 null), startupRoute?, moduleOrder?(모듈 이름 배열 또는 null) }
   */
  router.patch('/users/me/settings', auth, async (req, res) => {
    const parsed = PrefsPatch.safeParse(req.body ?? {});
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      res.status(400).json({ success: false, code: 'INVALID', error: issue ? `${issue.path.join('.') || '설정'}: ${issue.message}` : '설정이 올바르지 않습니다.' });
      return;
    }
    if (Object.keys(parsed.data).length === 0) {
      res.status(400).json({ success: false, code: 'INVALID', error: '변경할 설정이 없습니다.' });
      return;
    }
    try {
      res.json({ success: true, data: await writePrefs(services.db, req.auth!.userId, parsed.data) });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  });

  /**
   * POST /core/users/me/settings/migrate — 이 기기에 남은 예전 값(테마·첫 화면)을 한 번 서버로 옮김
   * 이미 옮겼거나 서버에 값이 있으면 바꾸지 않는다. { prefs, migrated: [칸 이름] }
   */
  router.post('/users/me/settings/migrate', auth, async (req, res) => {
    const parsed = PrefsMigrate.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ success: false, code: 'INVALID', error: '옮길 설정이 올바르지 않습니다.' });
      return;
    }
    try {
      res.json({ success: true, data: await migrateLocalPrefs(services.db, req.auth!.userId, parsed.data) });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  });

  /**
   * POST /core/users/me/settings/detect-language — 첫 로그인 때 화면 언어를 브라우저 언어로 한 번 맞춤
   * Body: { candidates?: navigator.languages }. 목록 → Accept-Language → 서버 기본값(DEFAULT_LANGUAGE) 순서로 지원 언어를 고른다.
   * 언어를 이미 정했으면(본인이 고름·이미 맞춤) 바꾸지 않고 지금 설정을 돌려준다.
   */
  router.post('/users/me/settings/detect-language', auth, async (req, res) => {
    const parsed = LanguageDetect.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ success: false, code: 'INVALID', error: '언어 목록이 올바르지 않습니다.' });
      return;
    }
    try {
      const userId = req.auth!.userId;
      const current = await readPrefs(services.db, userId);
      if (current.languageSource !== null) {
        res.json({ success: true, data: current });
        return;
      }
      const language = pickLanguage(parsed.data.candidates, req.get('accept-language'), getSettings().defaultLanguage.value);
      res.json({ success: true, data: await applyDetectedLanguage(services.db, userId, language) });
    } catch (err) {
      res.status(500).json({ success: false, error: (err as Error).message });
    }
  });

  // ── 환율 API ───────────────────────────────────────────────────

  /**
   * GET /core/exchange-rates — 특정 날짜의 환율 조회
   *
   * Query: from (기준 통화), to (대상 통화), date (YYYY-MM-DD, 생략 시 최신)
   *
   * 예: GET /core/exchange-rates?from=USD&to=KRW&date=2024-01-15
   */
  router.get('/exchange-rates', auth, async (req, res) => {
    const schema = z.object({
      from: z.string().min(1).max(10).toUpperCase(),
      to: z.string().min(1).max(10).toUpperCase(),
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    });

    const parsed = schema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: parsed.error.message });
      return;
    }

    const { from, to, date } = parsed.data;

    try {
      const database = services.db;

      const rateData = date
        ? await getRateForDate(database, date, from, to, services.integrations)
        : await getLatestRate(database, from, to, services.integrations);

      res.json({ success: true, data: rateData });
    } catch (err) {
      sendRateError(res, err);
    }
  });

  /**
   * POST /core/exchange-rates/convert — 금액 환율 변환
   *
   * Body: { amount, from, to, date? }
   */
  router.post('/exchange-rates/convert', auth, async (req, res) => {
    const schema = z.object({
      amount: z.number().positive(),
      from: z.string().min(1).max(10),
      to: z.string().min(1).max(10),
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    });

    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: parsed.error.message });
      return;
    }

    const { amount, from, to, date } = parsed.data;

    try {
      const database = services.db;

      const result = await convertAmount(database, amount, from, to, date, services.integrations);
      res.json({ success: true, data: result });
    } catch (err) {
      sendRateError(res, err);
    }
  });

  /**
   * POST /core/exchange-rates/refresh — 특정 날짜·통화 쌍 환율 강제 갱신 (관리자만 — 외부 요청 한도를 씀)
   *
   * DB에 캐시된 데이터가 있어도 API에서 다시 fetch 후 덮어쓴다.
   * Body: { from, to, date }
   */
  router.post('/exchange-rates/refresh', adminGuard, async (req, res) => {
    const schema = z.object({
      from: z.string().min(1).max(10),
      to: z.string().min(1).max(10),
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    });

    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, error: parsed.error.message });
      return;
    }

    const { from, to, date } = parsed.data;

    try {
      const database = services.db;

      // 기존 캐시 삭제 후 재조회 (강제 갱신)
      await database.query(
        'DELETE FROM exchange_rates WHERE rate_date = $1 AND base = $2 AND target = $3',
        [date, from.toUpperCase(), to.toUpperCase()],
      );

      const rateData = await getRateForDate(database, date, from, to, services.integrations);
      res.json({ success: true, data: rateData });
    } catch (err) {
      sendRateError(res, err);
    }
  });

  return router;
}
