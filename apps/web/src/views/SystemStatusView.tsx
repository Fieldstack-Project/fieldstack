import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

// ─── 서버 상태 화면 ─────────────────────────────────────────────────────────────
// 설치 마법사도 로그인 화면도 아닌 경우에 보여 준다.
//   - recovery_needed: 설치 표시(installed.lock)는 없는데 기존 데이터가 있음 → 새 관리자 등록을 막고 복구 안내
//   - starting:        서버가 앱을 시작하는 중 (DB 연결·마이그레이션)
//   - restoring:       관리자가 백업에서 복원하는 중 (앱을 멈추고 DB·첨부를 바꾼 뒤 다시 시작)
//   - error:           설치는 됐지만 앱을 시작하지 못함 (DB 장애·권한·설정 누락) → 이유와 할 일
// 서버 상태가 바뀌면(/setup/status) onChange로 알려 상위 화면이 알맞은 화면으로 바꾼다.

export interface ServerStatus {
  installed: boolean;
  /** 서버 기본 언어 (예전 서버는 주지 않음) */
  defaultLanguage?: string;
  ready?: boolean;
  state?: "setup" | "recovery_needed" | "installing" | "starting" | "ready" | "error" | "stopping" | "restoring";
  recovery?: { evidence: { kind: string; message: string; path?: string }[]; guide: string[] };
  error?: { code: string; message: string; hint: string; detail?: string; retryable: boolean; nextRetryAt?: string };
}

export async function fetchServerStatus(): Promise<ServerStatus> {
  const res = await fetch("/setup/status");
  const json = await res.json() as { success: boolean; data?: ServerStatus };
  if (!json.data) throw new Error("status unavailable");
  return json.data;
}

interface Props {
  status: ServerStatus;
  onChange: (next: ServerStatus) => void;
}

export function SystemStatusView({ status, onChange }: Props) {
  const { t } = useTranslation();
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState<string | null>(null);

  const recheck = async () => {
    setChecking(true);
    setCheckError(null);
    try {
      onChange(await fetchServerStatus());
    } catch {
      setCheckError(t("systemStatus.unreachable"));
    } finally {
      setChecking(false);
    }
  };

  // 시작 중·오류(자동 재시도)면 저절로 다시 확인
  useEffect(() => {
    if (status.state !== "starting" && status.state !== "error" && status.state !== "stopping" && status.state !== "restoring") return;
    const timer = setInterval(() => { void recheck(); }, status.state === "error" ? 5000 : 1500);
    return () => clearInterval(timer);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status.state]);

  return (
    <div className="setup-shell">
      <div className="setup-card">
        <div className="setup-header">
          <div className="setup-brand">
            <img className="setup-brand-logo" src="/icons/icon.svg" alt="" aria-hidden="true" />
            <span className="setup-brand-name">Fieldstack</span>
          </div>
        </div>
        <div className="setup-body">
          {status.state === "recovery_needed" && (
            <>
              <h2 className="setup-title">{t("systemStatus.recovery.title")}</h2>
              <p className="setup-desc">{t("systemStatus.recovery.desc")}</p>
              <div className="setup-alert warn" style={{ marginBottom: 16 }}>
                <strong>{t("systemStatus.recovery.found")}</strong>
                <ul style={{ margin: "6px 0 0", paddingLeft: 18 }}>
                  {(status.recovery?.evidence ?? []).map((ev) => (
                    <li key={`${ev.kind}-${ev.path ?? ""}`}>
                      {ev.message}
                      {ev.path && <><br /><code style={{ wordBreak: "break-all" }}>{ev.path}</code></>}
                    </li>
                  ))}
                </ul>
              </div>
              <p className="setup-section-title">{t("systemStatus.recovery.tryThis")}</p>
              <ol className="setup-desc" style={{ paddingLeft: 18 }}>
                {(status.recovery?.guide ?? []).map((g) => <li key={g} style={{ marginBottom: 6 }}>{g}</li>)}
              </ol>
            </>
          )}

          {status.state === "restoring" && (
            <>
              <h2 className="setup-title">{t("systemStatus.restoring.title")}</h2>
              <p className="setup-desc">
                <span className="setup-spinner" style={{ marginRight: 8 }} />
                {t("systemStatus.restoring.desc")}
              </p>
            </>
          )}

          {(status.state === "starting" || status.state === "stopping") && (
            <>
              <h2 className="setup-title">{t("systemStatus.starting.title")}</h2>
              <p className="setup-desc">
                <span className="setup-spinner" style={{ marginRight: 8 }} />
                {t("systemStatus.starting.desc")}
              </p>
            </>
          )}

          {status.state === "error" && status.error && (
            <>
              <h2 className="setup-title">{t("systemStatus.error.title")}</h2>
              {status.installed ? (
                <p className="setup-desc">{t("systemStatus.error.installed")}</p>
              ) : (
                <p className="setup-desc">{t("systemStatus.error.notInstalled")}</p>
              )}
              <div className="setup-alert error" style={{ marginBottom: 16 }}>
                <strong>{status.error.message}</strong>
                <div style={{ marginTop: 6 }}>{status.error.hint}</div>
                {status.error.detail && (
                  <div style={{ marginTop: 6, fontSize: 12, opacity: 0.8, wordBreak: "break-all" }}>
                    {t("systemStatus.error.detail")} {status.error.detail}
                  </div>
                )}
                <div style={{ marginTop: 6, fontSize: 12, opacity: 0.8 }}>{t("systemStatus.error.code")} {status.error.code}</div>
              </div>
              {status.error.retryable ? (
                <p className="setup-desc">{t("systemStatus.error.retryable")}</p>
              ) : (
                <p className="setup-desc">{t("systemStatus.error.restartNeeded")}</p>
              )}
            </>
          )}

          {checkError && <div className="setup-alert error">{checkError}</div>}

          <div className="setup-footer">
            <button className="setup-btn primary" onClick={() => { void recheck(); }} disabled={checking}>
              {checking ? t("systemStatus.checking") : t("systemStatus.recheck")}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
