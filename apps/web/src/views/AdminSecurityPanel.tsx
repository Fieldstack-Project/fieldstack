import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import { Alert, Button, Modal, RadioGroup, Switch } from "@fieldstack/controls";

import { apiFetch } from "../lib/apiFetch";
import { TotpSetupModal } from "./TotpSetupView";

// 관리 화면 "보안 설정" 위쪽 — 로그인 방법·회원가입·2단계 인증 요구 (5부 F5).
// 저장할 때 서버가 관리자 PIN을 묻고(5분 안에 맞혔으면 안 물음), 바뀐 내용은 감사 로그에 남는다.
// 마지막 로그인 방법을 끄는 것은 화면도 막고 서버도 거절한다(LAST_LOGIN_METHOD).
// 패스키·외부 로그인(OIDC)이 생기면 서버의 methods 목록에 함께 나온다 — 화면은 그 목록으로 센다.

type Registration = "off" | "whitelist" | "open";

interface AuthPolicy {
  passwordLogin: boolean;
  registration: Registration;
  requireMfa: boolean;
}

interface LoginMethod {
  id: string;
  label: string;
  enabled: boolean;
  /** 켜져 있어도 실제로 쓸 수 있는지 (예: 패스키는 등록한 관리자가 있어야) */
  usable: boolean;
}

interface SecurityOverview {
  policy: AuthPolicy;
  methods: LoginMethod[];
  emailVerificationAvailable: boolean;
  selfTotpEnabled: boolean;
  activeWhitelistRules: number;
}

const REGISTRATION_OPTIONS: { value: Registration; label: string }[] = [
  { value: "off", label: "끔 — 관리자가 만든 초대 링크로만 가입 (기본)" },
  { value: "whitelist", label: "화이트리스트에 있는 이메일·도메인만 스스로 가입" },
  { value: "open", label: "누구나 스스로 가입" },
];

function samePolicy(a: AuthPolicy, b: AuthPolicy): boolean {
  return a.passwordLogin === b.passwordLogin && a.registration === b.registration && a.requireMfa === b.requireMfa;
}

export function AdminSecurityPanel() {
  const { t } = useTranslation();
  const [overview, setOverview] = useState<SecurityOverview | null>(null);
  const [draft, setDraft] = useState<AuthPolicy | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [saving, setSaving] = useState(false);
  const [lastMethodAlert, setLastMethodAlert] = useState(false);
  const [totpOpen, setTotpOpen] = useState(false);

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      const res = await apiFetch("/admin/security");
      const json = (await res.json()) as { success: boolean; error?: string; data?: SecurityOverview };
      if (!res.ok || !json.success || !json.data) {
        setLoadError(json.error ?? "보안 설정을 불러오지 못했습니다.");
        return;
      }
      setOverview(json.data);
      setDraft(json.data.policy);
    } catch {
      setLoadError("서버 연결 실패");
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  if (loadError) return <Alert variant="error">{loadError}</Alert>;
  if (!overview || !draft) return <p className="admin-help-text">불러오는 중…</p>;

  // 비밀번호 말고 켜져 있고 쓸 수 있는 로그인 방법이 있는지 (지금은 비밀번호뿐 — 패스키·OIDC 자리)
  const otherUsableMethod = overview.methods.some((m) => m.id !== "password" && m.enabled && m.usable);
  const otherMethods = overview.methods.filter((m) => m.id !== "password");
  const dirty = !samePolicy(draft, overview.policy);
  const mfaBlocked = !overview.selfTotpEnabled && !overview.policy.requireMfa;

  const update = (patch: Partial<AuthPolicy>) => {
    setDraft({ ...draft, ...patch });
    setSaved(false);
    setSaveError(null);
  };

  const onPasswordLogin = (next: boolean) => {
    if (!next && !otherUsableMethod) {
      setLastMethodAlert(true);
      return;
    }
    update({ passwordLogin: next });
  };

  const save = async () => {
    if (saving || !dirty) return;
    setSaving(true);
    setSaveError(null);
    setSaved(false);
    try {
      const res = await apiFetch("/admin/security", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(draft),
      });
      const json = (await res.json().catch(() => ({}))) as {
        success?: boolean;
        code?: string;
        error?: string;
        data?: SecurityOverview;
      };
      if (json.code === "LAST_LOGIN_METHOD") {
        setLastMethodAlert(true);
        return;
      }
      if (!res.ok || !json.success || !json.data) {
        setSaveError(
          json.code === "PIN_REQUIRED"
            ? "관리자 PIN을 넣지 않아 저장하지 않았습니다."
            : json.error ?? "저장하지 못했습니다.",
        );
        return;
      }
      setOverview(json.data);
      setDraft(json.data.policy);
      setSaved(true);
    } catch {
      setSaveError("서버 연결 실패");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="admin-security">
      {/* 로그인 방법 */}
      <p className="admin-panel-sub-title">로그인 방법</p>
      <div className="admin-reset-zone admin-security-card">
        <div className="admin-security-row">
          <div className="admin-reset-zone-info">
            <p className="admin-reset-zone-title">비밀번호 로그인</p>
            <p className="admin-reset-zone-desc">이메일과 비밀번호로 로그인합니다.</p>
          </div>
          <Switch
            id="sec-password-login"
            checked={draft.passwordLogin}
            onChange={onPasswordLogin}
            label={draft.passwordLogin ? "켜짐" : "꺼짐"}
          />
        </div>
        {otherMethods.length === 0 && (
          <p className="admin-help-text">
            패스키·외부 계정 로그인(OIDC)은 아직 없습니다. 생기면 여기에 함께 나오고, 그때부터 비밀번호 로그인을 끌 수 있습니다.
          </p>
        )}
      </div>

      {/* 회원가입 */}
      <p className="admin-panel-sub-title">회원가입 허용</p>
      <div className="admin-reset-zone admin-security-card">
        <RadioGroup
          name="sec-registration"
          options={REGISTRATION_OPTIONS}
          value={draft.registration}
          onChange={(value) => update({ registration: value as Registration })}
        />
        <p className="admin-help-text">
          초대 링크는 어느 쪽이든 그대로 됩니다.
          {!overview.emailVerificationAvailable &&
            " 메일 서버(SMTP)가 아직 없어 가입할 때 이메일 확인을 하지 않습니다 — 스스로 가입한 계정은 일반 사용자로 바로 쓸 수 있고, 사용자 목록에 \"이메일 확인 안 됨\"으로 표시됩니다."}
        </p>
        {draft.registration === "whitelist" && overview.activeWhitelistRules === 0 && (
          <Alert variant="warning">
            켜진 화이트리스트 규칙이 없어 지금은 아무도 가입할 수 없습니다. 사용자 관리 → Whitelist에서 이메일이나 도메인을 추가하세요.
          </Alert>
        )}
        {draft.registration === "open" && overview.activeWhitelistRules > 0 && (
          <Alert variant="warning">
            켜진 화이트리스트 규칙이 {overview.activeWhitelistRules}개 있어, "누구나"여도 규칙에 맞는 이메일만 가입·로그인할 수 있습니다
            (설치할 때 관리자 이메일 규칙이 하나 생깁니다). 정말 누구나 받으려면 사용자 관리 → Whitelist에서 규칙을 끄세요.
          </Alert>
        )}
      </div>

      {/* 2단계 인증 요구 */}
      <p className="admin-panel-sub-title">2단계 인증 요구</p>
      <div className="admin-reset-zone admin-security-card">
        <div className="admin-security-row">
          <div className="admin-reset-zone-info">
            <p className="admin-reset-zone-title">모든 계정에 2단계 인증 요구</p>
            <p className="admin-reset-zone-desc">
              켜면 인증 앱을 등록하지 않은 사용자는 로그인한 뒤 등록을 마쳐야 앱을 쓸 수 있습니다.
            </p>
          </div>
          <Switch
            id="sec-require-mfa"
            checked={draft.requireMfa}
            onChange={(next) => update({ requireMfa: next })}
            disabled={mfaBlocked}
            label={draft.requireMfa ? "켜짐" : "꺼짐"}
          />
        </div>
        {overview.selfTotpEnabled ? (
          <p className="admin-help-text">내 계정은 2단계 인증을 등록했습니다.</p>
        ) : (
          <div className="admin-security-row">
            <p className="admin-help-text">
              켜려면 먼저 내 계정에 2단계 인증을 등록해야 합니다 (켠 사람이 먼저 막히지 않도록).
            </p>
            <Button size="sm" type="button" onClick={() => setTotpOpen(true)}>
              내 2단계 인증 등록
            </Button>
          </div>
        )}
      </div>

      <div className="admin-security-actions">
        {saveError && <p className="admin-pin-error" role="alert">{saveError}</p>}
        {saved && !dirty && <p className="admin-security-saved" role="status">저장했습니다.</p>}
        <Button size="sm" type="button" disabled={!dirty || saving} onClick={() => setDraft(overview.policy)}>
          되돌리기
        </Button>
        <Button size="sm" variant="primary" type="button" disabled={!dirty || saving} loading={saving} onClick={() => void save()}>
          저장
        </Button>
      </div>
      <p className="admin-help-text">저장할 때 관리자 PIN을 묻습니다 (5분 안에 맞혔으면 묻지 않음).</p>

      <Modal
        open={lastMethodAlert}
        onClose={() => setLastMethodAlert(false)}
        title="로그인 방법"
        size="sm"
        footer={
          <Button variant="primary" type="button" onClick={() => setLastMethodAlert(false)}>
            확인
          </Button>
        }
      >
        <p className="admin-reset-zone-desc" role="alert">{t("adminSecurity.lastLoginMethod")}</p>
      </Modal>

      {totpOpen && (
        <TotpSetupModal
          onClose={() => setTotpOpen(false)}
          onDone={() => {
            setTotpOpen(false);
            void load();
          }}
        />
      )}
    </div>
  );
}
