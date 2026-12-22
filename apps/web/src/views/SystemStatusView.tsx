import { useEffect, useState } from "react";

// ─── 서버 상태 화면 ─────────────────────────────────────────────────────────────
// 설치 마법사도 로그인 화면도 아닌 경우에 보여 준다.
//   - recovery_needed: 설치 표시(installed.lock)는 없는데 기존 데이터가 있음 → 새 관리자 등록을 막고 복구 안내
//   - starting:        서버가 앱을 시작하는 중 (DB 연결·마이그레이션)
//   - restoring:       관리자가 백업에서 복원하는 중 (앱을 멈추고 DB·첨부를 바꾼 뒤 다시 시작)
//   - error:           설치는 됐지만 앱을 시작하지 못함 (DB 장애·권한·설정 누락) → 이유와 할 일
// 서버 상태가 바뀌면(/setup/status) onChange로 알려 상위 화면이 알맞은 화면으로 바꾼다.

export interface ServerStatus {
  installed: boolean;
  ready?: boolean;
  state?: "setup" | "recovery_needed" | "installing" | "starting" | "ready" | "error" | "stopping" | "restoring";
  recovery?: { evidence: { kind: string; message: string; path?: string }[]; guide: string[] };
  error?: { code: string; message: string; hint: string; detail?: string; retryable: boolean; nextRetryAt?: string };
}

export async function fetchServerStatus(): Promise<ServerStatus> {
  const res = await fetch("/setup/status");
  const json = await res.json() as { success: boolean; data?: ServerStatus };
  if (!json.data) throw new Error("상태를 읽지 못했습니다.");
  return json.data;
}

interface Props {
  status: ServerStatus;
  onChange: (next: ServerStatus) => void;
}

export function SystemStatusView({ status, onChange }: Props) {
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState<string | null>(null);

  const recheck = async () => {
    setChecking(true);
    setCheckError(null);
    try {
      onChange(await fetchServerStatus());
    } catch {
      setCheckError("서버에 연결하지 못했습니다. 서버가 켜져 있는지 확인하세요.");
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
            <div className="setup-brand-logo">F</div>
            <span className="setup-brand-name">Fieldstack</span>
          </div>
        </div>
        <div className="setup-body">
          {status.state === "recovery_needed" && (
            <>
              <h2 className="setup-title">기존 데이터가 있습니다</h2>
              <p className="setup-desc">
                설치 표시 파일(installed.lock)이 없어 새 설치처럼 보이지만, 이전에 쓰던 데이터를 찾았습니다.
                기존 데이터를 새 설치로 덮지 않도록 새 관리자 등록을 막았습니다.
              </p>
              <div className="setup-alert warn" style={{ marginBottom: 16 }}>
                <strong>찾은 데이터</strong>
                <ul style={{ margin: "6px 0 0", paddingLeft: 18 }}>
                  {(status.recovery?.evidence ?? []).map((ev) => (
                    <li key={`${ev.kind}-${ev.path ?? ""}`}>
                      {ev.message}
                      {ev.path && <><br /><code style={{ wordBreak: "break-all" }}>{ev.path}</code></>}
                    </li>
                  ))}
                </ul>
              </div>
              <p className="setup-section-title">이렇게 해 보세요</p>
              <ol className="setup-desc" style={{ paddingLeft: 18 }}>
                {(status.recovery?.guide ?? []).map((g) => <li key={g} style={{ marginBottom: 6 }}>{g}</li>)}
              </ol>
            </>
          )}

          {status.state === "restoring" && (
            <>
              <h2 className="setup-title">백업에서 복원하는 중</h2>
              <p className="setup-desc">
                <span className="setup-spinner" style={{ marginRight: 8 }} />
                관리자가 백업 복원을 시작했습니다. 데이터베이스와 첨부 파일을 바꾸는 동안 잠시 기다려 주세요.
                끝나면 로그인 화면으로 넘어갑니다 (다시 로그인해야 합니다).
              </p>
            </>
          )}

          {(status.state === "starting" || status.state === "stopping") && (
            <>
              <h2 className="setup-title">서버를 준비하는 중</h2>
              <p className="setup-desc">
                <span className="setup-spinner" style={{ marginRight: 8 }} />
                데이터베이스에 연결하고 있습니다. 준비되면 로그인 화면으로 넘어갑니다.
              </p>
            </>
          )}

          {status.state === "error" && status.error && (
            <>
              <h2 className="setup-title">서버를 시작하지 못했습니다</h2>
              {status.installed ? (
                <p className="setup-desc">
                  설치 정보와 데이터는 그대로 있습니다. 아래 문제를 해결하면 로그인 화면으로 넘어갑니다.
                  (설치 마법사는 열지 않습니다 — 기존 설치를 새 설치로 바꾸지 않도록.)
                </p>
              ) : (
                <p className="setup-desc">
                  아직 설치하지 않았지만, 아래 문제 때문에 설치를 시작하지 않았습니다.
                  문제를 해결하면 설치 화면으로 넘어갑니다.
                </p>
              )}
              <div className="setup-alert error" style={{ marginBottom: 16 }}>
                <strong>{status.error.message}</strong>
                <div style={{ marginTop: 6 }}>{status.error.hint}</div>
                {status.error.detail && (
                  <div style={{ marginTop: 6, fontSize: 12, opacity: 0.8, wordBreak: "break-all" }}>
                    자세한 내용: {status.error.detail}
                  </div>
                )}
                <div style={{ marginTop: 6, fontSize: 12, opacity: 0.8 }}>오류 코드: {status.error.code}</div>
              </div>
              {status.error.retryable ? (
                <p className="setup-desc">서버가 저절로 다시 시도합니다. 문제를 고친 뒤 기다리거나 아래 버튼을 누르세요.</p>
              ) : (
                <p className="setup-desc">이 문제는 고친 뒤 서버를 다시 시작해야 합니다.</p>
              )}
            </>
          )}

          {checkError && <div className="setup-alert error">{checkError}</div>}

          <div className="setup-footer">
            <button className="setup-btn primary" onClick={() => { void recheck(); }} disabled={checking}>
              {checking ? "확인 중..." : "다시 확인"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
