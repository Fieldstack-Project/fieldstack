import { type ChangeEvent, type FormEvent, useEffect, useRef, useState } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";

import { Icon } from "@fieldstack/controls";
import {
  ADMIN_PIN_POLICY,
  checkNewAdminPin,
  isEasyAdminPin,
  PASSWORD_POLICY,
  reachServer,
  validatePassword,
} from "@fieldstack/core/browser";

import { PasswordMatchHint } from "../components/PasswordMatchHint";
import { passwordProblemText, PasswordRuleList } from "../components/PasswordRuleList";
import {
  dotState,
  nextStep,
  previousStep,
  RETRY_EDIT_STEP,
  stepPosition,
  WIZARD_STEPS,
  type WizardStep,
} from "../lib/setupWizardSteps";

// 설치 마법사 (F5 후속): 시작(설치 코드) → 데이터베이스 → 관리자 계정 → 설치 → 바로 메인 화면.
// 설치를 마친 응답이 방금 만든 관리자의 세션을 주므로 로그인 화면을 거치지 않는다. 새로 고침 등으로 그 응답을
// 받지 못했을 때만 완료 화면에서 로그인 화면으로 간다.
// DB 설정과 관리자 계정을 다른 단계로 나눴다. 입력한 값은 이 화면(루트)에 두므로 "이전"으로 오가도 남는다.
// 화면 문구는 모두 i18n 키(setup.*). 서버가 보내는 진행·오류 문장은 서버 문구 그대로 보인다.

// ─── Types ────────────────────────────────────────────────────────────────────

type DbProvider = "postgres" | "sqlite";
type RuntimeId = "docker" | "systemd" | "native";
type RuntimeStatus = "ready" | "installed_not_running" | "not_installed";

interface RuntimeOption {
  id: RuntimeId;
  label: string;
  description: string;
  status: RuntimeStatus;
  canAutoProvision: boolean;
  details: Record<string, unknown>;
}

type SetupStep =
  | "db_connect"
  | "db_check"
  | "db_migrate"
  | "admin_create"
  | "config_save"
  | "lock_write"
  | "app_start";

interface ProgressEntry {
  step: SetupStep;
  status: "idle" | "running" | "done" | "error";
  message: string;
  /** 오류일 때: 무엇을 하면 되는지 */
  hint?: string;
  /** 기존 데이터가 있어 막혔을 때: 찾은 흔적과 복구 안내 */
  evidence?: { kind: string; message: string; path?: string }[];
  guide?: string[];
}

/** 서버가 돌려주는 오류 (JSON 응답·SSE error 이벤트 공통) */
interface SetupErrorBody {
  code?: string;
  error?: string | unknown;
  hint?: string;
  detail?: string;
  evidence?: { kind: string; message: string; path?: string }[];
  guide?: string[];
}

/** 환경변수로 정한 JWT 비밀값이 너무 짧음 (GET /setup/status — 이름·문제 종류만, 값은 없음) */
interface SecretWarning {
  name: "JWT_SECRET" | "JWT_REFRESH_SECRET";
  problem: "too_short";
}

interface SecretCheck {
  runtime: "container" | "systemd" | "direct";
  platform: "railway" | null;
  warnings: SecretWarning[];
}

/** 설치를 마친 응답의 마지막 이벤트로 받는 첫 관리자 세션 */
export interface FirstSession {
  email: string;
  isAdmin: boolean;
  tokens: { accessToken: string; refreshToken: string };
}

interface ConfigFormData {
  email: string;
  password: string;
  confirmPassword: string;
  pin: string;
  dbProvider: DbProvider;
  postgresUrl: string;
  sqlitePath: string;
  selectedRuntime: RuntimeId | null;
}

const EMPTY_FORM: ConfigFormData = {
  email: "",
  password: "",
  confirmPassword: "",
  pin: "",
  dbProvider: "postgres",
  postgresUrl: "",
  sqlitePath: "db/fieldstack.db",
  selectedRuntime: null,
};

type SetField = <K extends keyof ConfigFormData>(key: K, val: ConfigFormData[K]) => void;

// ─── API helpers ──────────────────────────────────────────────────────────────

const API_BASE = "";

// 설치 코드: 서버 콘솔에 표시된 코드. 설치 API마다 헤더로 보낸다.
// 새로 고침해도 다시 묻지 않도록 이 탭의 sessionStorage에만 둔다 (설치가 끝나면 지움).
const SETUP_CODE_KEY = "fs_setup_code";

function getSetupCode(): string {
  try { return sessionStorage.getItem(SETUP_CODE_KEY) ?? ""; } catch { return ""; }
}

function saveSetupCode(code: string) {
  try { sessionStorage.setItem(SETUP_CODE_KEY, code); } catch { /* ignore */ }
}

function clearSetupCode() {
  try { sessionStorage.removeItem(SETUP_CODE_KEY); } catch { /* ignore */ }
}

function setupHeaders(json = false): Record<string, string> {
  return {
    ...(json ? { "Content-Type": "application/json" } : {}),
    "x-setup-code": getSetupCode(),
  };
}

/** 서버 오류 응답을 한 문장으로 (오류 + 안내) */
function describeSetupError(body: SetupErrorBody, fallback: string): string {
  const main = typeof body.error === "string" ? body.error : fallback;
  return body.hint ? `${main} — ${body.hint}` : main;
}

async function verifySetupCode(t: TFunction, code: string): Promise<void> {
  const res = await reachServer(() => fetch(`${API_BASE}/setup/verify-code`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-setup-code": code },
    body: "{}",
  }));
  if (!res.ok) {
    const body = await res.json().catch(() => ({})) as SetupErrorBody;
    throw new Error(describeSetupError(body, t("setup.welcome.codeCheckFailed")));
  }
}

interface DbOptions {
  /** 설치 마법사가 DB를 직접 띄울 수 있는지 (컨테이너 이미지에서는 꺼짐) */
  autoSetup: boolean;
  /** 환경변수로 정해진 DB (주소는 비밀번호를 가린 값) */
  fromEnv: { provider: DbProvider; display: string } | null;
}

async function fetchDbOptions(t: TFunction): Promise<DbOptions> {
  const res = await reachServer(() => fetch(`${API_BASE}/setup/db/options`, { headers: setupHeaders() }));
  if (!res.ok) throw new Error(t("setup.db.optionsFailed"));
  const json = await res.json() as { success: boolean; data: DbOptions };
  return json.data;
}

async function detectRuntimes(t: TFunction): Promise<{ runtimes: RuntimeOption[] }> {
  const res = await reachServer(() => fetch(`${API_BASE}/setup/db/detect`, { headers: setupHeaders() }));
  if (!res.ok) throw new Error(t("setup.db.detectFailed"));
  const json = await res.json() as { success: boolean; data: { runtimes: RuntimeOption[] } };
  return json.data;
}

async function testDbConnection(
  t: TFunction,
  provider: DbProvider,
  url?: string,
  sqlitePath?: string,
): Promise<void> {
  const res = await reachServer(() => fetch(`${API_BASE}/setup/db/test`, {
    method: "POST",
    headers: setupHeaders(true),
    body: JSON.stringify({ provider, url, sqlitePath }),
  }));
  if (!res.ok) {
    const err = await res.json().catch(() => ({})) as SetupErrorBody;
    const guide = err.guide && err.guide.length > 0 ? `\n${err.guide.map((g) => `• ${g}`).join("\n")}` : "";
    throw new Error(describeSetupError(err, t("setup.db.testFailed")) + guide);
  }
}

async function fetchSecretCheck(): Promise<SecretCheck | null> {
  try {
    const res = await fetch(`${API_BASE}/setup/status`);
    const json = await res.json() as { success: boolean; data?: { secrets?: SecretCheck } };
    return json.data?.secrets ?? null;
  } catch {
    return null;
  }
}

// ─── Step indicators ──────────────────────────────────────────────────────────

function StepDots({ current }: { current: WizardStep }) {
  const { t } = useTranslation();
  const pos = stepPosition(current);
  const label = t(`setup.steps.${current}`);
  return (
    <div className="setup-steps" aria-label={t("setup.steps.position", { current: pos.current, total: pos.total, label })}>
      {WIZARD_STEPS.map((s) => {
        const state = dotState(s, current);
        return (
          <div
            key={s}
            className={`setup-step-dot${state === "todo" ? "" : ` ${state}`}`}
            title={t(`setup.steps.${s}`)}
            aria-hidden="true"
          />
        );
      })}
      <span className="setup-step-label" aria-hidden="true">
        {pos.current}/{pos.total} · {label}
      </span>
    </div>
  );
}

// ─── 너무 짧은 JWT 비밀값 경고 (첫 화면) ──────────────────────────────────────

function SecretWarningBox({ check }: { check: SecretCheck }) {
  const { t } = useTranslation();
  const where =
    check.platform === "railway"
      ? t("setup.secrets.whereRailway")
      : check.runtime === "container"
      ? t("setup.secrets.whereContainer")
      : check.runtime === "systemd"
      ? t("setup.secrets.whereSystemd")
      : t("setup.secrets.whereDirect");
  return (
    <div className="setup-alert error" role="alert">
      <strong>{t("setup.secrets.title")}</strong>
      <ul className="setup-secret-list">
        {check.warnings.map((w) => (
          <li key={w.name}>
            <code>{w.name}</code> — {t(`setup.secrets.problem.${w.problem}`)}
          </li>
        ))}
      </ul>
      <p className="setup-secret-p">{t("setup.secrets.what")}</p>
      <p className="setup-secret-p">{where}</p>
      <p className="setup-secret-p">
        {t("setup.secrets.generate")} <code>openssl rand -base64 48</code>
      </p>
      <p className="setup-secret-p">{t("setup.secrets.never")}</p>
    </div>
  );
}

// ─── Step 1: Welcome ──────────────────────────────────────────────────────────

function WelcomeStep({ onNext, secrets }: { onNext: () => void; secrets: SecretCheck | null }) {
  const { t } = useTranslation();
  const [code, setCode] = useState(getSetupCode());
  const [checking, setChecking] = useState(false);
  const [codeError, setCodeError] = useState<string | null>(null);

  const handleNext = async () => {
    if (!code.trim()) {
      setCodeError(t("setup.welcome.codeRequired"));
      return;
    }
    setChecking(true);
    setCodeError(null);
    try {
      await verifySetupCode(t, code.trim());
      saveSetupCode(code.trim());
      onNext();
    } catch (e: unknown) {
      setCodeError((e as Error).message);
    } finally {
      setChecking(false);
    }
  };

  return (
    <>
      <div className="setup-welcome">
        <div className="setup-welcome-hero">
          <h2 className="setup-title">{t("setup.welcome.title")}</h2>
          <p className="setup-desc">{t("setup.welcome.desc")}</p>
        </div>
        <div className="setup-feature-list">
          <div className="setup-feature-item">
            <Icon name="check" className="setup-feature-item-icon" />
            <span>{t("setup.welcome.feature1")}</span>
          </div>
          <div className="setup-feature-item">
            <Icon name="check" className="setup-feature-item-icon" />
            <span>{t("setup.welcome.feature2")}</span>
          </div>
          <div className="setup-feature-item">
            <Icon name="check" className="setup-feature-item-icon" />
            <span>{t("setup.welcome.feature3")}</span>
          </div>
        </div>
      </div>
      {secrets && <SecretWarningBox check={secrets} />}
      <div className="setup-section">
        <div className="setup-field">
          <label className="setup-label" htmlFor="sw-setup-code">{t("setup.welcome.codeLabel")}</label>
          <input
            id="sw-setup-code"
            className={`setup-input${codeError ? " error" : ""}`}
            value={code}
            onChange={(e: ChangeEvent<HTMLInputElement>) => { setCode(e.target.value); setCodeError(null); }}
            onKeyDown={(e) => { if (e.key === "Enter") void handleNext(); }}
            placeholder="XXXX-XXXX-XXXX"
            autoComplete="off"
            spellCheck={false}
          />
          <span className="setup-input-hint">{t("setup.welcome.codeHint")}</span>
          {codeError && <span className="setup-input-error">{codeError}</span>}
        </div>
      </div>
      <div className="setup-footer">
        <button className="setup-btn primary" onClick={() => { void handleNext(); }} disabled={checking}>
          {checking ? t("setup.welcome.checking") : <>{t("setup.welcome.start")} <Icon name="arrow-right" /></>}
        </button>
      </div>
    </>
  );
}

// ─── Step 2: Database ─────────────────────────────────────────────────────────

/** DB 단계에서 이전·다음으로 오가도 남아야 하는 것 (루트에 둔다) */
interface DbStepState {
  connOk: boolean;
  showManualUrl: boolean;
}

interface DatabaseStepProps {
  form: ConfigFormData;
  set: SetField;
  dbState: DbStepState;
  setDbState: (patch: Partial<DbStepState>) => void;
  onNext: () => void;
  onBack: () => void;
}

function DatabaseStep({ form, set, dbState, setDbState, onNext, onBack }: DatabaseStepProps) {
  const { t } = useTranslation();
  const { connOk, showManualUrl } = dbState;
  const setConnOk = (v: boolean) => setDbState({ connOk: v });
  const [errors, setErrors] = useState<{ postgresUrl?: string; general?: string }>({});
  const [dbOptions, setDbOptions] = useState<DbOptions | null>(null);
  const [runtimes, setRuntimes] = useState<RuntimeOption[] | null>(null);
  const [runtimeLoading, setRuntimeLoading] = useState(false);
  const [runtimeError, setRuntimeError] = useState<string | null>(null);
  const [provisionStatus, setProvisionStatus] = useState<string | null>(null);
  const [provisioning, setProvisioning] = useState(false);
  const [testingConn, setTestingConn] = useState(false);
  const provisionRef = useRef<AbortController | null>(null);

  const setField: SetField = (key, val) => {
    set(key, val);
    if (key === "postgresUrl") {
      setConnOk(false);
      setErrors((prev) => ({ ...prev, postgresUrl: undefined }));
    }
  };

  // DB 설정 방식 확인 (환경변수로 정한 DB·자동 준비 가능 여부)
  useEffect(() => {
    fetchDbOptions(t)
      .then((opts) => {
        setDbOptions(opts);
        if (opts.fromEnv) {
          set("dbProvider", opts.fromEnv.provider);
        } else if (!opts.autoSetup) {
          setDbState({ showManualUrl: true });
        }
      })
      .catch(() => setDbOptions({ autoSetup: true, fromEnv: null }));
    // 화면을 처음 열 때 한 번만
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const envDb = dbOptions?.fromEnv ?? null;
  const autoSetup = dbOptions?.autoSetup ?? false;

  // 런타임 감지 (postgres 탭 클릭 시, 자동 준비를 쓸 수 있을 때만)
  useEffect(() => {
    if (!dbOptions || envDb || !autoSetup) return;
    if (form.dbProvider !== "postgres" || runtimes !== null) return;
    setRuntimeLoading(true);
    setRuntimeError(null);
    detectRuntimes(t)
      .then(({ runtimes: r }) => {
        setRuntimes(r);
        // 고른 것이 없으면 가장 좋은 런타임을 고름 (이전으로 돌아왔을 때 고른 값은 그대로)
        if (!form.selectedRuntime) {
          const best = r.find((rt) => rt.status === "ready") ?? r[0];
          if (best) set("selectedRuntime", best.id);
        }
      })
      .catch((e: unknown) => {
        setRuntimeError((e as Error).message);
      })
      .finally(() => setRuntimeLoading(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [form.dbProvider, dbOptions]);

  // 단계를 떠나면 진행 중인 자동 설치 스트림을 끊는다
  useEffect(() => () => provisionRef.current?.abort(), []);

  // DB 자동 프로비저닝 (SSE)
  const handleProvision = async () => {
    if (!form.selectedRuntime) return;
    setProvisioning(true);
    setProvisionStatus(t("setup.db.provisionStarting"));
    setConnOk(false);
    setErrors({});

    const ctrl = new AbortController();
    provisionRef.current = ctrl;

    try {
      const res = await reachServer(() => fetch(`${API_BASE}/setup/db/provision`, {
        method: "POST",
        headers: setupHeaders(true),
        body: JSON.stringify({ runtime: form.selectedRuntime }),
        signal: ctrl.signal,
      }));
      if (!res.ok) {
        const body = await res.json().catch(() => ({})) as SetupErrorBody;
        throw new Error(describeSetupError(body, t("setup.db.provisionFailed")));
      }

      const reader = res.body?.getReader();
      if (!reader) throw new Error(t("setup.streamUnreadable"));
      const decoder = new TextDecoder();
      let buffer = "";

      while (true) {
        const { done, value } = await reachServer(() => reader.read());
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.startsWith("data: ")) continue;
          const payload = JSON.parse(line.slice(6)) as {
            step: string;
            status: string;
            message: string;
            connectionUrl?: string;
            error?: string;
          };
          setProvisionStatus(payload.message);
          if (payload.status === "error") {
            setErrors({ general: payload.message + (payload.error ? `: ${payload.error}` : "") });
            setProvisioning(false);
            return;
          }
          if (payload.connectionUrl) {
            set("postgresUrl", payload.connectionUrl);
            setConnOk(true);
          }
        }
      }
    } catch (e: unknown) {
      if ((e as Error).name !== "AbortError") {
        setErrors({ general: (e as Error).message });
      }
    } finally {
      setProvisioning(false);
      provisionRef.current = null;
    }
  };

  // 환경변수로 정한 DB 연결 테스트
  const handleTestEnvDb = async () => {
    if (!envDb) return;
    setTestingConn(true);
    setConnOk(false);
    setErrors({});
    try {
      await testDbConnection(t, envDb.provider);
      setConnOk(true);
    } catch (e: unknown) {
      setErrors({ general: (e as Error).message });
    } finally {
      setTestingConn(false);
    }
  };

  // 수동 연결 테스트
  const handleTestConnection = async () => {
    if (!form.postgresUrl) {
      setErrors({ postgresUrl: t("setup.db.urlRequired") });
      return;
    }
    setTestingConn(true);
    setConnOk(false);
    setErrors({});
    try {
      await testDbConnection(t, "postgres", form.postgresUrl);
      setConnOk(true);
    } catch (e: unknown) {
      setErrors({ postgresUrl: (e as Error).message });
    } finally {
      setTestingConn(false);
    }
  };

  const validate = (): boolean => {
    const next: typeof errors = {};
    if (envDb && !connOk) {
      next.general = t("setup.db.testFirst");
    } else if (!envDb && form.dbProvider === "postgres" && !connOk) {
      next.postgresUrl = form.postgresUrl ? t("setup.db.testFirst") : t("setup.db.urlOrAuto");
    }
    setErrors(next);
    return Object.keys(next).length === 0;
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (provisioning) return;
    if (validate()) onNext();
  };

  const selectedRuntime = runtimes?.find((r) => r.id === form.selectedRuntime);
  const canProvision =
    form.dbProvider === "postgres" &&
    selectedRuntime?.canAutoProvision === true &&
    !provisioning;

  return (
    <form onSubmit={handleSubmit} noValidate>
      <h2 className="setup-title">{t("setup.db.title")}</h2>
      <p className="setup-desc">{t("setup.db.desc")}</p>

      <div className="setup-section">
        {!dbOptions && (
          <p className="setup-input-hint">
            <span className="setup-spinner" /> {t("setup.db.optionsLoading")}
          </p>
        )}

        {envDb && (
          <>
            <div className="setup-alert ok" style={{ wordBreak: "break-all" }}>
              {t("setup.db.fromEnv", { provider: envDb.provider === "postgres" ? "PostgreSQL" : "SQLite" })}{" "}
              <code style={{ fontSize: "11px" }}>{envDb.display}</code>
            </div>
            <p className="setup-input-hint">{t("setup.db.fromEnvHint")}</p>
            <div style={{ display: "flex", gap: 8, marginTop: 6 }}>
              <button
                type="button"
                className="setup-btn-provision"
                onClick={handleTestEnvDb}
                disabled={testingConn}
              >
                {testingConn ? <><span className="setup-spinner" /> {t("setup.db.testing")}</> : t("setup.db.test")}
              </button>
              {connOk && <span className="setup-provision-status" style={{ color: "var(--ok)" }}><Icon name="circle-check" /> {t("setup.db.testOk")}</span>}
            </div>
            {errors.general && (
              <div className="setup-alert error" style={{ whiteSpace: "pre-line" }}>{errors.general}</div>
            )}
          </>
        )}

        {dbOptions && !envDb && (<>
        <div className="setup-db-tabs">
          <button
            type="button"
            className={`setup-db-tab${form.dbProvider === "postgres" ? " selected" : ""}`}
            onClick={() => { set("dbProvider", "postgres"); setConnOk(false); }}
          >
            <div className="setup-db-tab-name">PostgreSQL</div>
            <div className="setup-db-tab-desc">{t("setup.db.postgresDesc")}</div>
          </button>
          <button
            type="button"
            className={`setup-db-tab${form.dbProvider === "sqlite" ? " selected" : ""}`}
            onClick={() => set("dbProvider", "sqlite")}
          >
            <div className="setup-db-tab-name">SQLite</div>
            <div className="setup-db-tab-desc">{t("setup.db.sqliteDesc")}</div>
          </button>
        </div>

        {form.dbProvider === "sqlite" && (
          <>
            <div className="setup-alert warn">{t("setup.db.sqliteWarn")}</div>
            <div className="setup-field">
              <label className="setup-label" htmlFor="sw-sqlite">{t("setup.db.sqlitePath")}</label>
              <input
                id="sw-sqlite"
                type="text"
                className="setup-input"
                value={form.sqlitePath}
                onChange={(e: ChangeEvent<HTMLInputElement>) => setField("sqlitePath", e.target.value)}
              />
              <p className="setup-input-hint">{t("setup.db.sqlitePathHint")}</p>
            </div>
          </>
        )}

        {form.dbProvider === "postgres" && (
          <>
            {/* 런타임 선택 */}
            {runtimeLoading && (
              <p className="setup-input-hint">
                <span className="setup-spinner" /> {t("setup.db.detecting")}
              </p>
            )}
            {runtimeError && (
              <div className="setup-alert error">{runtimeError}</div>
            )}
            {runtimes && (
              <div className="setup-runtime-list">
                {runtimes.map((rt) => {
                  const badgeCls =
                    rt.status === "ready" ? "ready" :
                    rt.status === "installed_not_running" ? "warn" : "error";
                  return (
                    <div
                      key={rt.id}
                      className={`setup-runtime-item${form.selectedRuntime === rt.id ? " selected" : ""}${!rt.canAutoProvision && rt.status !== "ready" ? " disabled" : ""}`}
                      onClick={() => {
                        if (rt.canAutoProvision || rt.status === "ready") {
                          set("selectedRuntime", rt.id);
                        }
                      }}
                    >
                      <div className="setup-runtime-radio">
                        <div className="setup-runtime-radio-dot" />
                      </div>
                      <div className="setup-runtime-info">
                        <div className="setup-runtime-label">{rt.label}</div>
                        <div className="setup-runtime-desc">{rt.description}</div>
                      </div>
                      <span className={`setup-runtime-badge ${badgeCls}`}>{t(`setup.db.runtimeStatus.${rt.status}`)}</span>
                    </div>
                  );
                })}
              </div>
            )}

            {!autoSetup && <p className="setup-input-hint">{t("setup.db.noAutoSetup")}</p>}

            {/* 자동 설치 버튼 */}
            {autoSetup && runtimes && !showManualUrl && (
              <div className="setup-provision-row">
                <button
                  type="button"
                  className="setup-btn-provision"
                  disabled={!canProvision || connOk}
                  onClick={handleProvision}
                >
                  {provisioning ? (
                    <><span className="setup-spinner" /> {t("setup.db.provisioning")}</>
                  ) : connOk ? <><Icon name="circle-check" /> {t("setup.db.connected")}</> : t("setup.db.provision")}
                </button>
                {provisionStatus && (
                  <span className="setup-provision-status">{provisionStatus}</span>
                )}
              </div>
            )}

            {errors.general && (
              <div className="setup-alert error">{errors.general}</div>
            )}

            {/* 수동 URL 입력 토글 (자동 준비를 쓸 수 있을 때만) */}
            {autoSetup && (
              <button
                type="button"
                className="setup-manual-toggle"
                onClick={() => setDbState({ showManualUrl: !showManualUrl, connOk: false })}
              >
                {showManualUrl ? <><Icon name="chevron-up" size="sm" /> {t("setup.db.backToAuto")}</> : t("setup.db.manualUrl")}
              </button>
            )}

            {showManualUrl && (
              <div className="setup-field">
                <label className="setup-label" htmlFor="sw-pg-url">{t("setup.db.urlLabel")}</label>
                <input
                  id="sw-pg-url"
                  type="text"
                  className={`setup-input${errors.postgresUrl ? " error" : ""}`}
                  value={form.postgresUrl}
                  onChange={(e: ChangeEvent<HTMLInputElement>) => setField("postgresUrl", e.target.value)}
                  placeholder="postgresql://user:pass@localhost:5432/db"
                />
                {errors.postgresUrl && <span className="setup-input-error">{errors.postgresUrl}</span>}
                <div style={{ display: "flex", gap: 8, marginTop: 6 }}>
                  <button
                    type="button"
                    className="setup-btn-provision"
                    onClick={handleTestConnection}
                    disabled={testingConn}
                  >
                    {testingConn ? <><span className="setup-spinner" /> {t("setup.db.testing")}</> : t("setup.db.test")}
                  </button>
                  {connOk && <span className="setup-provision-status" style={{ color: "var(--ok)" }}><Icon name="circle-check" /> {t("setup.db.testOk")}</span>}
                </div>
              </div>
            )}

            {/* 프로비저닝 후 URL 표시 */}
            {!showManualUrl && form.postgresUrl && connOk && (
              <div className="setup-alert ok" style={{ wordBreak: "break-all" }}>
                <Icon name="circle-check" /> {t("setup.db.connectedTo")} <code style={{ fontSize: "11px" }}>{form.postgresUrl}</code>
              </div>
            )}

            {!showManualUrl && errors.postgresUrl && (
              <div className="setup-alert error">{errors.postgresUrl}</div>
            )}
          </>
        )}
        </>)}
      </div>

      <div className="setup-footer">
        <button type="button" className="setup-btn secondary" onClick={onBack} disabled={provisioning}>
          {t("setup.back")}
        </button>
        <button type="submit" className="setup-btn primary" disabled={provisioning}>
          {t("setup.next")} <Icon name="arrow-right" />
        </button>
      </div>
    </form>
  );
}

// ─── Step 3: Admin account ────────────────────────────────────────────────────

interface AdminStepProps {
  form: ConfigFormData;
  set: SetField;
  onNext: () => void;
  onBack: () => void;
}

type AdminErrors = Partial<Record<"email" | "password" | "confirmPassword" | "pin", string>>;

function AdminStep({ form, set, onNext, onBack }: AdminStepProps) {
  const { t } = useTranslation();
  const [pwTouched, setPwTouched] = useState(form.password.length > 0);
  const [errors, setErrors] = useState<AdminErrors>({});

  const setField: SetField = (key, val) => {
    set(key, val);
    setErrors((prev) => ({ ...prev, [key]: undefined }));
  };

  const validate = (): boolean => {
    const next: AdminErrors = {};
    if (!form.email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(form.email)) {
      next.email = t("setup.admin.invalidEmail");
    }
    const pwRules = validatePassword(form.password);
    if (!pwRules.valid) {
      next.password = t("passwordPolicy.weak", { reason: passwordProblemText(t, pwRules.problems) });
    }
    if (form.password !== form.confirmPassword) {
      next.confirmPassword = t("setup.admin.mismatch");
    }
    const pinProblem = checkNewAdminPin(form.pin);
    if (pinProblem === "format") {
      next.pin = t("adminPin.format", { min: ADMIN_PIN_POLICY.minLength, max: ADMIN_PIN_POLICY.maxLength });
    } else if (pinProblem === "easy") {
      next.pin = t("adminPin.easy");
    }
    setErrors(next);
    return Object.keys(next).length === 0;
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (validate()) onNext();
  };

  return (
    <form onSubmit={handleSubmit} noValidate>
      <h2 className="setup-title">{t("setup.admin.title")}</h2>
      <p className="setup-desc">{t("setup.admin.desc")}</p>

      <div className="setup-section">
        <div className="setup-field">
          <label className="setup-label" htmlFor="sw-email">{t("setup.admin.email")}</label>
          <input
            id="sw-email"
            type="email"
            className={`setup-input${errors.email ? " error" : ""}`}
            value={form.email}
            onChange={(e: ChangeEvent<HTMLInputElement>) => setField("email", e.target.value)}
            placeholder="admin@example.com"
            autoComplete="email"
          />
          {errors.email && <span className="setup-input-error">{errors.email}</span>}
        </div>

        <div className="setup-field">
          <label className="setup-label" htmlFor="sw-pw">{t("setup.admin.password")}</label>
          <input
            id="sw-pw"
            type="password"
            className={`setup-input${errors.password ? " error" : ""}`}
            value={form.password}
            onChange={(e: ChangeEvent<HTMLInputElement>) => { setField("password", e.target.value); setPwTouched(true); }}
            placeholder={t("passwordPolicy.rules.length", { min: PASSWORD_POLICY.minLength, max: PASSWORD_POLICY.maxLength })}
            autoComplete="new-password"
            aria-describedby="sw-pw-rules"
          />
          <PasswordRuleList id="sw-pw-rules" value={form.password} active={pwTouched || Boolean(errors.password)} />
          {errors.password && <span className="setup-input-error">{errors.password}</span>}
        </div>

        <div className="setup-field">
          <label className="setup-label" htmlFor="sw-pw2">{t("setup.admin.confirm")}</label>
          <input
            id="sw-pw2"
            type="password"
            className={`setup-input${errors.confirmPassword ? " error" : ""}`}
            value={form.confirmPassword}
            onChange={(e: ChangeEvent<HTMLInputElement>) => setField("confirmPassword", e.target.value)}
            placeholder={t("setup.admin.confirmPlaceholder")}
            autoComplete="new-password"
            aria-describedby="sw-pw2-match"
          />
          <PasswordMatchHint id="sw-pw2-match" password={form.password} confirm={form.confirmPassword} />
          {errors.confirmPassword && form.confirmPassword.length === 0 && (
            <span className="setup-input-error">{errors.confirmPassword}</span>
          )}
        </div>

        <div className="setup-field">
          <label className="setup-label" htmlFor="sw-pin">{t("setup.admin.pin")}</label>
          <input
            id="sw-pin"
            type="password"
            inputMode="numeric"
            className={`setup-input${errors.pin ? " error" : ""}`}
            value={form.pin}
            onChange={(e: ChangeEvent<HTMLInputElement>) => setField("pin", e.target.value.replace(/\D/g, ""))}
            placeholder={t("setup.admin.pinPlaceholder", { min: ADMIN_PIN_POLICY.minLength, max: ADMIN_PIN_POLICY.maxLength })}
            maxLength={ADMIN_PIN_POLICY.maxLength}
            autoComplete="new-password"
          />
          {errors.pin
            ? <span className="setup-input-error">{errors.pin}</span>
            : form.pin.length >= ADMIN_PIN_POLICY.minLength && isEasyAdminPin(form.pin)
            ? <span className="setup-input-error" role="alert">{t("adminPin.easy")}</span>
            : (
              <span className="setup-input-hint">
                {t("adminPin.hint", { min: ADMIN_PIN_POLICY.minLength, max: ADMIN_PIN_POLICY.maxLength })}{" "}
                {t("setup.admin.pinHint")}
              </span>
            )}
        </div>
      </div>

      <div className="setup-footer">
        <button type="button" className="setup-btn secondary" onClick={onBack}>
          {t("setup.back")}
        </button>
        <button type="submit" className="setup-btn primary">
          {t("setup.install")} <Icon name="arrow-right" />
        </button>
      </div>
    </form>
  );
}

// ─── Step 4: Progress ──────────────────────────────────────────────────────────

const SETUP_STEPS_ORDER: SetupStep[] = [
  "db_connect",
  "db_check",
  "db_migrate",
  "admin_create",
  "config_save",
  "lock_write",
  "app_start",
];

interface ProgressStepProps {
  entries: ProgressEntry[];
  hasError: boolean;
  /** 끝나서 메인 화면을 여는 중 */
  opening: boolean;
}

function ProgressStep({ entries, hasError, opening }: ProgressStepProps) {
  const { t } = useTranslation();
  const iconFor = (status: ProgressEntry["status"]) => {
    if (status === "done") return <Icon name="check" size="sm" />;
    if (status === "running") return <span className="setup-spinner" />;
    if (status === "error") return <Icon name="x" size="sm" />;
    return "·";
  };

  return (
    <>
      <h2 className="setup-title">{t("setup.progress.title")}</h2>
      <p className="setup-desc">{t("setup.progress.desc")}</p>
      <div className="setup-progress-list">
        {SETUP_STEPS_ORDER.map((step) => {
          const entry = entries.find((e) => e.step === step);
          const status = entry?.status ?? "idle";
          return (
            <div key={step} className="setup-progress-item">
              <div className={`setup-progress-icon ${status}`}>
                {iconFor(status)}
              </div>
              <div className="setup-progress-content">
                <div className="setup-progress-step-name">{t(`setup.progress.steps.${step}`)}</div>
                {entry && (
                  <div className="setup-progress-step-msg">{entry.message}</div>
                )}
                {entry?.hint && (
                  <div className="setup-progress-step-msg"><Icon name="arrow-right" size="sm" /> {entry.hint}</div>
                )}
                {entry?.evidence && entry.evidence.length > 0 && (
                  <ul className="setup-progress-step-msg" style={{ margin: "6px 0 0", paddingLeft: 18 }}>
                    {entry.evidence.map((ev) => (
                      <li key={`${ev.kind}-${ev.path ?? ""}`}>{ev.message}{ev.path ? ` (${ev.path})` : ""}</li>
                    ))}
                  </ul>
                )}
                {entry?.guide && entry.guide.length > 0 && (
                  <ol className="setup-progress-step-msg" style={{ margin: "6px 0 0", paddingLeft: 18 }}>
                    {entry.guide.map((g) => <li key={g}>{g}</li>)}
                  </ol>
                )}
              </div>
            </div>
          );
        })}
      </div>
      {hasError && <div className="setup-alert error">{t("setup.progress.failed")}</div>}
      {opening && <div className="setup-alert ok" role="status">{t("setup.progress.opening")}</div>}
    </>
  );
}

// ─── Step 5: Complete ──────────────────────────────────────────────────────────

// 설치는 끝났지만 세션을 받지 못했을 때만 보인다 (설치 중 새로 고침, 연결이 끊김 등)
function CompleteStep({ onGoLogin }: { onGoLogin: () => void }) {
  const { t } = useTranslation();
  return (
    <div className="setup-complete">
      <div className="setup-complete-icon"><Icon name="check" size="xl" /></div>
      <h2 className="setup-complete-title">{t("setup.complete.title")}</h2>
      <p className="setup-complete-desc">{t("setup.complete.desc")}</p>
      <button className="setup-btn primary" onClick={onGoLogin}>
        {t("setup.complete.goLogin")}
      </button>
    </div>
  );
}

// ─── 새로고침 복구 ────────────────────────────────────────────────────────────

const RECOVERY_KEY = 'fs_setup_recovery';

interface RecoveryData {
  entries: ProgressEntry[];
  hasError: boolean;
}

function saveRecovery(entries: ProgressEntry[], hasError: boolean) {
  try {
    sessionStorage.setItem(RECOVERY_KEY, JSON.stringify({ entries, hasError } satisfies RecoveryData));
  } catch { /* ignore */ }
}

function loadRecovery(): RecoveryData | null {
  try {
    const raw = sessionStorage.getItem(RECOVERY_KEY);
    if (!raw) return null;
    return JSON.parse(raw) as RecoveryData;
  } catch { return null; }
}

function clearRecovery() {
  try { sessionStorage.removeItem(RECOVERY_KEY); } catch { /* ignore */ }
}

// ─── Root Wizard ──────────────────────────────────────────────────────────────

export function SetupWizardView({ onInstalled }: { onInstalled: (session: FirstSession) => void }) {
  const { t } = useTranslation();
  // 새로고침 시 progress 단계 복원
  const [recovered] = useState(loadRecovery);

  const [step, setStep] = useState<WizardStep>(recovered ? "progress" : "welcome");
  const [form, setForm] = useState<ConfigFormData>(EMPTY_FORM);
  const [dbState, setDbStateRaw] = useState<DbStepState>({ connOk: false, showManualUrl: false });
  const [submitted, setSubmitted] = useState<ConfigFormData | null>(null);
  const [progressEntries, setProgressEntries] = useState<ProgressEntry[]>(recovered?.entries ?? []);
  const [hasError, setHasError] = useState(recovered?.hasError ?? false);
  const [opening, setOpening] = useState(false);
  const [isRestored, setIsRestored] = useState(recovered !== null);
  const [secrets, setSecrets] = useState<SecretCheck | null>(null);

  const set: SetField = (key, val) => setForm((prev) => ({ ...prev, [key]: val }));
  const setDbState = (patch: Partial<DbStepState>) => setDbStateRaw((prev) => ({ ...prev, ...patch }));

  // 첫 화면: 환경변수로 정한 JWT 비밀값이 너무 짧으면 미리 알려 준다 (이름만, 값은 없음)
  useEffect(() => {
    void fetchSecretCheck().then(setSecrets);
  }, []);

  // 복원된 상태: /setup/status 폴링 → 서버가 이미 완료했으면 complete로 이동
  useEffect(() => {
    if (!isRestored) return;
    let cancelled = false;

    const poll = async () => {
      for (let i = 0; i < 8 && !cancelled; i++) {
        try {
          const res = await fetch('/setup/status');
          const json = await res.json() as { success: boolean; data?: { installed?: boolean; ready?: boolean; state?: string } };
          // 설치 표시가 있고 앱이 준비됐으면 완료. (예전 서버는 ready를 주지 않으므로 installed만 봄)
          if (json.data?.installed === true && (json.data.ready ?? true)) {
            clearRecovery();
            setStep('complete');
            return;
          }
          if (json.data?.installed === true && json.data.state === 'error') {
            // 설치는 됐지만 앱 시작 실패 — 상위 화면이 오류 안내를 보여 줌
            clearRecovery();
            window.location.reload();
            return;
          }
        } catch { /* API가 아직 답하지 않음 */ }
        await new Promise<void>((r) => setTimeout(r, 1500));
      }
      // 폴링 종료 — 설치 상태 미확정: 복구 배너 유지, 유저가 재시도 가능
    };

    void poll();
    return () => { cancelled = true; };
  }, [isRestored]);

  // progress 단계의 상태가 바뀔 때마다 sessionStorage에 저장
  useEffect(() => {
    if (step === 'progress') {
      saveRecovery(progressEntries, hasError);
    }
  }, [step, progressEntries, hasError]);

  const goBack = () => {
    const prev = previousStep(step);
    if (prev) setStep(prev);
  };

  const startInstall = () => {
    setSubmitted(form);
    setIsRestored(false);
    setStep(nextStep("admin"));
    void runSetup(form);
  };

  const runSetup = async (data: ConfigFormData) => {
    setProgressEntries([]);
    setHasError(false);

    const body = {
      admin: {
        email: data.email,
        password: data.password,
        pin: data.pin,
      },
      db: {
        provider: data.dbProvider,
        url: data.dbProvider === "postgres" ? data.postgresUrl : undefined,
        sqlitePath: data.dbProvider === "sqlite" ? data.sqlitePath : undefined,
      },
    };

    try {
      const res = await reachServer(() => fetch(`${API_BASE}/setup/complete`, {
        method: "POST",
        headers: setupHeaders(true),
        body: JSON.stringify(body),
      }));

      // 시작 전에 막힌 경우(설치 코드·이미 설치됨·진행 중·기존 데이터·필수 설정)는 JSON 오류
      if (!(res.headers.get("content-type") ?? "").includes("text/event-stream")) {
        const err = await res.json().catch(() => ({})) as SetupErrorBody;
        setProgressEntries([{
          step: "db_connect",
          status: "error",
          message: typeof err.error === "string" ? err.error : t("setup.progress.startFailed"),
          ...(err.hint ? { hint: err.hint } : {}),
          ...(err.evidence ? { evidence: err.evidence } : {}),
          ...(err.guide ? { guide: err.guide } : {}),
        }]);
        setHasError(true);
        return;
      }

      let session: FirstSession | null = null;
      const reader = res.body?.getReader();
      if (!reader) throw new Error(t("setup.streamUnreadable"));
      const decoder = new TextDecoder();
      let buffer = "";

      while (true) {
        const { done, value } = await reachServer(() => reader.read());
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.startsWith("data: ")) continue;
          const payload = JSON.parse(line.slice(6)) as
            | { step: "session"; session: FirstSession }
            | (SetupErrorBody & {
                step: SetupStep;
                status: "running" | "done" | "error";
                message: string;
                error?: string;
              });
          if (payload.step === "session") {
            session = payload.session; // 진행 목록에 넣지 않는다 (진행 상황은 이 탭에 저장되므로)
            continue;
          }
          setProgressEntries((prev) => {
            const existing = prev.findIndex((e) => e.step === payload.step);
            const entry: ProgressEntry = {
              step: payload.step,
              status: payload.status,
              message: payload.message + (payload.error ? `: ${payload.error}` : ""),
              ...(payload.hint ? { hint: payload.hint } : {}),
              ...(payload.evidence ? { evidence: payload.evidence } : {}),
              ...(payload.guide ? { guide: payload.guide } : {}),
            };
            if (existing >= 0) {
              return prev.map((e, i) => (i === existing ? entry : e));
            }
            return [...prev, entry];
          });
          if (payload.status === "error") {
            setHasError(true);
            return;
          }
        }
      }

      // 성공 완료 — 마지막 단계가 끝난 것을 잠깐 보여 준 뒤 바로 메인 화면으로 (세션을 못 받았으면 완료 화면)
      clearRecovery();
      const received = session;
      if (!received) {
        setStep("complete");
        return;
      }
      setOpening(true);
      setTimeout(() => {
        clearSetupCode();
        clearRecovery();
        onInstalled(received);
      }, 1000);
    } catch (e: unknown) {
      setProgressEntries((prev) => [
        ...prev,
        { step: "db_connect", status: "error", message: (e as Error).message },
      ]);
      setHasError(true);
    }
  };

  const handleGoLogin = () => {
    // 서버는 이미 같은 포트에서 앱 모드로 바뀌었다 (재시작 없음). 새로 읽어 로그인 화면으로.
    clearSetupCode();
    window.location.href = "/";
  };

  return (
    <div className="setup-shell">
      <div className="setup-card">
        <div className="setup-header">
          <div className="setup-brand">
            <img className="setup-brand-logo" src="/icons/icon.svg" alt="" aria-hidden="true" />
            <span className="setup-brand-name">{t("setup.brand")}</span>
          </div>
          <StepDots current={step} />
        </div>
        <div className="setup-body">
          {step === "welcome" && (
            <WelcomeStep onNext={() => setStep(nextStep("welcome"))} secrets={secrets} />
          )}
          {step === "database" && (
            <DatabaseStep
              form={form}
              set={set}
              dbState={dbState}
              setDbState={setDbState}
              onNext={() => setStep(nextStep("database"))}
              onBack={goBack}
            />
          )}
          {step === "admin" && (
            <AdminStep form={form} set={set} onNext={startInstall} onBack={goBack} />
          )}
          {step === "progress" && (
            <>
              {/* 새로고침/재접속 복구 배너 */}
              {isRestored && (
                <div className="setup-alert warn" style={{ marginBottom: 16 }}>
                  <strong>{t("setup.restored.title")}</strong> — {t("setup.restored.desc")}
                </div>
              )}
              <ProgressStep entries={progressEntries} hasError={hasError} opening={opening} />
              {(hasError || isRestored) && (
                <div className="setup-footer">
                  <button
                    className="setup-btn secondary"
                    onClick={() => {
                      clearRecovery();
                      setIsRestored(false);
                      // 새로 고침으로 복원했으면 입력값이 없으므로 처음(설치 코드)부터
                      setStep(submitted ? RETRY_EDIT_STEP : "welcome");
                    }}
                  >
                    <Icon name="chevron-left" /> {t("setup.progress.backToEdit")}
                  </button>
                  {submitted && !isRestored && (
                    <button
                      className="setup-btn primary"
                      onClick={() => { void runSetup(submitted); }}
                    >
                      {t("setup.progress.retry")}
                    </button>
                  )}
                </div>
              )}
            </>
          )}
          {step === "complete" && (
            <CompleteStep onGoLogin={handleGoLogin} />
          )}
        </div>
      </div>
    </div>
  );
}

// ─── re-export form type for main.tsx ─────────────────────────────────────────
export type { ConfigFormData };
