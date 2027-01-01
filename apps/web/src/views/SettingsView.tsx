import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";

import { Alert, Button, FormField, Modal, Select, Switch } from "@fieldstack/controls";

import { ModuleOrderList } from "../components/ModuleOrderList";
import { PasskeySection } from "../components/PasskeySection";
import { SsoSection } from "../components/SsoSection";
import { apiFetch } from "../lib/apiFetch";
import {
  CURRENCY_CODES,
  deviceTimezone,
  localeFor,
  type CurrencyCode,
  type Language,
} from "../lib/displayPrefs";
import { sameOrder, sortByOrder } from "../lib/moduleOrder";
import type { SsoNotice } from "../lib/sso";
import type { Look } from "../lib/theme";
import {
  savePrefs,
  timezoneOptions,
  type ServerPrefs,
  type StartupRoute,
  type ThemeName,
  type ThemeSetting,
} from "../lib/userPrefs";

import "../styles/settings.css";

// ── 개인 설정 (단계 13) ──────────────────────────────────────────
// 언어·시간대·표시 통화·테마·첫 화면·모듈 순서를 계정(서버)에 한 번에 저장한다. 예전에는 언어만 서버, 나머지는 이 브라우저에만 있었다.
// 테마는 고르는 즉시 미리 보여 주고, 취소하면 되돌린다.

export type SettingsTab = "general" | "notifications" | "modules";

interface SettingsViewProps {
  prefs: ServerPrefs;
  initialTab?: SettingsTab;
  /** 값이 바뀌면 모듈 목록을 다시 받는다 (사이드바에서 순서를 바꾼 뒤) */
  modulesRevision?: number;
  /** 테마·고대비 미리보기 (저장 전) */
  onPreviewLook: (look: Look) => void;
  onClose: () => void;
  onSaved: (next: ServerPrefs) => void;
  /** 비밀번호 바꾸기 화면으로 (#change-password) */
  onChangePassword?: () => void;
  /** 싱글 사인온에 갔다 온 결과 (연결됨·본인 확인됨·실패한 이유) */
  ssoNotice?: SsoNotice | null;
}

interface UserModule {
  name: string;
  displayName: string;
  description: string;
  basePath: string;
  version: string;
  enabled: boolean;
}

interface NotificationPref {
  event: string;
  audience: "user" | "admin";
  source: string;
  label: { ko: string; en: string };
  description: { ko: string; en: string };
  enabled: boolean;
}

interface Draft {
  language: Language;
  timezone: string | null;
  currency: CurrencyCode;
  theme: ThemeSetting;
  themeName: ThemeName;
  startupRoute: StartupRoute;
}

function draftFrom(p: ServerPrefs): Draft {
  return {
    language: p.language,
    timezone: p.timezone,
    currency: p.currency ?? "KRW",
    theme: p.theme ?? "system",
    themeName: p.themeName ?? "fieldstack",
    startupRoute: p.startupRoute ?? "home",
  };
}

const PREVIEW_AT = new Date("2026-12-23T05:07:00.000Z");

export function SettingsView({ prefs, initialTab = "general", modulesRevision = 0, onPreviewLook, onClose, onSaved, onChangePassword, ssoNotice = null }: SettingsViewProps) {
  const { t } = useTranslation();
  const [tab, setTab] = useState<SettingsTab>(initialTab);
  const initial = useMemo(() => draftFrom(prefs), [prefs]);
  const [draft, setDraft] = useState<Draft>(initial);
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [modules, setModules] = useState<UserModule[]>([]);
  /** 바꾼 모듈 순서 (저장 전). null 이면 바꾸지 않음 */
  const [orderDraft, setOrderDraft] = useState<string[] | null>(null);
  const [togglingModule, setTogglingModule] = useState<string | null>(null);
  const [notifyPrefs, setNotifyPrefs] = useState<NotificationPref[] | null>(null);
  const [savingEvent, setSavingEvent] = useState<string | null>(null);

  const fetchModules = useCallback(() => {
    apiFetch("/core/modules/me")
      .then((r) => r.json())
      .then((json: { success: boolean; data?: { modules: UserModule[] } }) => {
        if (json.success) setModules(json.data?.modules ?? []);
      })
      .catch(() => { /* 무음 처리 */ });
  }, []);

  const fetchNotifyPrefs = useCallback(() => {
    apiFetch("/core/notifications/prefs")
      .then((r) => r.json())
      .then((json: { success: boolean; data?: { prefs: NotificationPref[] } }) => {
        if (json.success) setNotifyPrefs(json.data?.prefs ?? []);
      })
      .catch(() => setNotifyPrefs([]));
  }, []);

  useEffect(() => { fetchModules(); }, [fetchModules, modulesRevision]);
  useEffect(() => { fetchNotifyPrefs(); }, [fetchNotifyPrefs]);

  const handleToggleModule = async (name: string) => {
    if (togglingModule) return;
    setTogglingModule(name);
    try {
      const res = await apiFetch(`/core/modules/${name}/toggle`, { method: "PATCH" });
      const json = (await res.json()) as { success: boolean; data?: { enabled: boolean } };
      if (json.success && json.data !== undefined) {
        setModules((prev) => prev.map((m) => (m.name === name ? { ...m, enabled: json.data!.enabled } : m)));
        // 끈 모듈은 순서에서 빠지고 다시 켠 모듈은 맨 아래로 가므로 순서를 서버에서 다시 받는다
        setOrderDraft((prev) => prev && prev.filter((n) => n !== name));
        fetchModules();
      }
    } catch {
      /* 무음 처리 */
    } finally {
      setTogglingModule(null);
    }
  };

  // 알림 켜기/끄기는 누르는 즉시 저장 (저장 단추와 따로)
  const handleToggleEvent = async (event: string, enabled: boolean) => {
    setSavingEvent(event);
    setError(null);
    try {
      const res = await apiFetch("/core/notifications/prefs", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prefs: [{ event, enabled }] }),
      });
      const json = (await res.json()) as { success: boolean; data?: { prefs: NotificationPref[] }; error?: string };
      if (!json.success) throw new Error(json.error ?? `HTTP ${res.status}`);
      setNotifyPrefs(json.data?.prefs ?? []);
    } catch (err) {
      setError(t("settings.saveFailed", { error: (err as Error).message }));
    } finally {
      setSavingEvent(null);
    }
  };

  // 순서는 켜 둔 모듈만 보여 주고 저장한다
  const enabledModules = modules.filter((m) => m.enabled);
  const orderedModules = sortByOrder(enabledModules, orderDraft);
  const orderDirty = !sameOrder(orderedModules, enabledModules);

  const isDirty =
    orderDirty ||
    draft.language !== initial.language ||
    draft.timezone !== initial.timezone ||
    draft.currency !== initial.currency ||
    draft.theme !== initial.theme ||
    draft.themeName !== initial.themeName ||
    draft.startupRoute !== initial.startupRoute;

  const handleClose = () => {
    if (isDirty && !window.confirm(t("settings.unsavedChanges"))) return;
    onPreviewLook({ theme: initial.theme, themeName: initial.themeName });
    onClose();
  };

  const handleSave = async () => {
    setIsSaving(true);
    setError(null);
    try {
      const next = await savePrefs({
        language: draft.language,
        timezone: draft.timezone,
        currency: draft.currency,
        theme: draft.theme,
        themeName: draft.themeName,
        startupRoute: draft.startupRoute,
        ...(orderDirty ? { moduleOrder: orderedModules.map((m) => m.name) } : {}),
      });
      onSaved(next);
      onClose();
    } catch (err) {
      setError(t("settings.saveFailed", { error: (err as Error).message }));
    } finally {
      setIsSaving(false);
    }
  };

  const tzList = useMemo(() => timezoneOptions(draft.timezone), [draft.timezone]);
  const lang = draft.language;
  const previewTz = draft.timezone ?? deviceTimezone();
  const preview = useMemo(() => {
    const locale = localeFor(draft.language);
    let when: string;
    let money: string;
    try {
      when = new Intl.DateTimeFormat(locale, {
        year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false, timeZone: previewTz,
      }).format(PREVIEW_AT);
      const zero = draft.currency === "KRW" || draft.currency === "JPY";
      money = new Intl.NumberFormat(locale, {
        style: "currency", currency: draft.currency, minimumFractionDigits: zero ? 0 : 2, maximumFractionDigits: zero ? 0 : 2,
      }).format(12345);
    } catch {
      when = PREVIEW_AT.toISOString();
      money = `12345 ${draft.currency}`;
    }
    return `${when} · ${money}`;
  }, [draft.language, draft.currency, previewTz]);

  const groups: { key: "user" | "admin"; title: string; items: NotificationPref[] }[] = notifyPrefs
    ? [
        { key: "user" as const, title: t("notifications.prefsUser"), items: notifyPrefs.filter((p) => p.audience === "user") },
        { key: "admin" as const, title: t("notifications.prefsAdmin"), items: notifyPrefs.filter((p) => p.audience === "admin") },
      ].filter((g) => g.items.length > 0)
    : [];

  return (
    <Modal
      open
      onClose={handleClose}
      title={t("settings.title")}
      size="md"
      footer={
        <>
          <Button type="button" onClick={handleClose} disabled={isSaving}>
            {t("settings.cancel")}
          </Button>
          <Button variant="primary" type="button" onClick={handleSave} disabled={!isDirty || isSaving} loading={isSaving}>
            {t("settings.save")}
          </Button>
        </>
      }
    >
      <p className="settings-dialog-subtitle">{t("settings.subtitle")}</p>

      <div className="settings-dialog-tabs" role="tablist">
        {(["general", "notifications", "modules"] as const).map((k) => (
          <button
            key={k}
            type="button"
            role="tab"
            aria-selected={tab === k}
            className="settings-tab"
            data-active={tab === k ? "" : undefined}
            onClick={() => setTab(k)}
          >
            {t(`settings.tabs.${k}`)}
          </button>
        ))}
      </div>

      {error && <Alert variant="error">{error}</Alert>}

      {tab === "general" && (
        <section className="settings-section" aria-labelledby="settings-prefs">
          <p className="settings-section-label" id="settings-prefs">{t("settings.preference.label")}</p>
          <FormField label={t("settings.preference.language")} htmlFor="settings-language">
            <Select
              id="settings-language"
              value={draft.language}
              onChange={(e) => setDraft({ ...draft, language: e.target.value === "en" ? "en" : "ko" })}
              options={[
                { label: "한국어", value: "ko" },
                { label: "English", value: "en" },
              ]}
            />
          </FormField>
          <FormField label={t("settings.preference.timezone")} htmlFor="settings-timezone" helpText={t("settings.preference.timezoneHint")}>
            <Select
              id="settings-timezone"
              value={draft.timezone ?? ""}
              onChange={(e) => setDraft({ ...draft, timezone: e.target.value === "" ? null : e.target.value })}
              options={[
                { label: t("settings.preference.timezoneDevice", { tz: deviceTimezone() }), value: "" },
                ...tzList.map((z) => ({ label: z, value: z })),
              ]}
            />
          </FormField>
          <FormField label={t("settings.preference.currency")} htmlFor="settings-currency" helpText={t("settings.preference.currencyHint")}>
            <Select
              id="settings-currency"
              value={draft.currency}
              onChange={(e) => setDraft({ ...draft, currency: e.target.value as CurrencyCode })}
              options={CURRENCY_CODES.map((c) => ({ label: c, value: c }))}
            />
          </FormField>
          <FormField label={t("settings.preference.theme")} htmlFor="settings-theme">
            <Select
              id="settings-theme"
              value={draft.theme}
              onChange={(e) => {
                const next = e.target.value as ThemeSetting;
                setDraft({ ...draft, theme: next });
                onPreviewLook({ theme: next, themeName: draft.themeName });
              }}
              options={[
                { label: t("settings.preference.themeLight"), value: "light" },
                { label: t("settings.preference.themeDark"), value: "dark" },
                { label: t("settings.preference.themeSystem"), value: "system" },
              ]}
            />
          </FormField>
          <FormField label={t("settings.preference.contrast")} htmlFor="settings-contrast" helpText={t("settings.preference.contrastHint")}>
            <Select
              id="settings-contrast"
              value={draft.themeName}
              onChange={(e) => {
                const next = e.target.value as ThemeName;
                setDraft({ ...draft, themeName: next });
                onPreviewLook({ theme: draft.theme, themeName: next });
              }}
              options={[
                { label: t("settings.preference.contrastDefault"), value: "fieldstack" },
                { label: t("settings.preference.contrastHigh"), value: "high-contrast" },
              ]}
            />
          </FormField>
          <FormField label={t("settings.preference.startupRoute")} htmlFor="settings-startup-route">
            <Select
              id="settings-startup-route"
              value={draft.startupRoute}
              onChange={(e) => setDraft({ ...draft, startupRoute: e.target.value as StartupRoute })}
              options={[
                { label: t("settings.preference.startupHome"), value: "home" },
                { label: t("settings.preference.startupMarketplace"), value: "marketplace" },
              ]}
            />
          </FormField>
          <p className="settings-preview" data-testid="settings-preview">
            <span className="settings-preview-label">{t("settings.preference.preview")}</span> {preview}
          </p>
        </section>
      )}

      {tab === "general" && onChangePassword && (
        <section className="settings-section" aria-labelledby="settings-account">
          <p className="settings-section-label" id="settings-account">{t("settings.account.label")}</p>
          <p className="settings-account-hint">{t("settings.account.changePasswordHint")}</p>
          <div>
            <Button type="button" size="sm" onClick={onChangePassword}>
              {t("settings.account.changePassword")}
            </Button>
          </div>
        </section>
      )}

      {tab === "general" && <PasskeySection />}
      {tab === "general" && <SsoSection notice={ssoNotice} />}

      {tab === "notifications" && (
        <section className="settings-section" aria-labelledby="settings-notify">
          <p className="settings-section-label" id="settings-notify">{t("notifications.prefsTitle")}</p>
          <p className="settings-hint">{t("notifications.prefsHint")}</p>
          {notifyPrefs === null && <p className="settings-hint">…</p>}
          {notifyPrefs !== null && groups.length === 0 && <p className="settings-hint">{t("notifications.prefsNone")}</p>}
          {groups.map((g) => (
            <div key={g.key} className="settings-notify-group">
              <p className="settings-notify-group-title">{g.title}</p>
              <ul className="settings-notify-list">
                {g.items.map((p) => (
                  <li key={p.event} className="settings-notify-item">
                    <div className="settings-notify-info">
                      <span className="settings-notify-name">{p.label[lang]}</span>
                      <span className="settings-notify-desc">{p.description[lang]}</span>
                    </div>
                    <Switch
                      id={`notify-${p.event}`}
                      checked={p.enabled}
                      disabled={savingEvent === p.event}
                      onChange={(v) => void handleToggleEvent(p.event, v)}
                    />
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </section>
      )}

      {tab === "modules" && orderedModules.length > 1 && (
        <section className="settings-section" aria-labelledby="settings-module-order">
          <p className="settings-section-label" id="settings-module-order">{t("settings.moduleOrder.label")}</p>
          <p className="settings-hint">{t("settings.moduleOrder.hint")}</p>
          <ModuleOrderList
            items={orderedModules.map((m) => ({ name: m.name, label: t(m.displayName, { defaultValue: m.name }) }))}
            onChange={setOrderDraft}
          />
        </section>
      )}

      {tab === "modules" && (
        <section className="settings-section" aria-labelledby="settings-modules">
          <p className="settings-section-label" id="settings-modules">{t("settings.modules.label")}</p>
          <ul className="settings-module-list">
            {modules.map((mod) => (
              <li key={mod.name} className="settings-module-item">
                <div className="settings-module-info">
                  <span className="settings-module-name">{t(mod.displayName, { defaultValue: mod.name })}</span>
                  <span className="settings-module-version">v{mod.version}</span>
                  {mod.description && (
                    <span className="settings-module-desc">{t(mod.description, { defaultValue: mod.description })}</span>
                  )}
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant={mod.enabled ? undefined : "primary"}
                  disabled={togglingModule === mod.name}
                  onClick={() => handleToggleModule(mod.name)}
                >
                  {togglingModule === mod.name ? "..." : mod.enabled ? t("settings.modules.disable") : t("settings.modules.enable")}
                </Button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </Modal>
  );
}
