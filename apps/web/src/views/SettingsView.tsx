import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { Alert, Button, Icon, PageHeader, Select, Spinner, Switch, Tabs, toIconName, useToast, type IconName } from "@fieldstack/controls";

import { ModuleOrderList } from "../components/ModuleOrderList";
import { PasskeySection } from "../components/PasskeySection";
import { SettingsRow, SettingsSection } from "../components/SettingsSection";
import { SsoSection } from "../components/SsoSection";
import { apiFetch } from "../lib/apiFetch";
import { CURRENCY_CODES, deviceTimezone, localeFor, type CurrencyCode } from "../lib/displayPrefs";
import { OrderSaver } from "../lib/dragReorder";
import { sortByOrder } from "../lib/moduleOrder";
import { SETTINGS_TABS, type SettingsTab } from "../lib/settingsTabs";
import type { SsoNotice } from "../lib/sso";
import {
  savePrefs,
  timezoneOptions,
  type PrefsPatch,
  type ServerPrefs,
  type StartupRoute,
  type ThemeName,
  type ThemeSetting,
} from "../lib/userPrefs";
import { MODULE_REGISTRY } from "../moduleRegistry";

import "../styles/settings.css";

// ── 설정 (#settings, #settings/<탭>) ─────────────────────────────
// 고르는 항목은 바꾸는 즉시 계정(서버)에 저장하고 "저장했습니다"를 잠깐 보여 준다. 실패하면 되돌리고 알림(Toast).
// 언어·모드 같은 개인 설정의 저장 차례와 되돌리기는 App 의 PrefsSaver 가 맡는다 — 화면을 떠나도 이어지게.

interface SettingsViewProps {
  tab: SettingsTab;
  onTabChange: (tab: SettingsTab) => void;
  prefs: ServerPrefs;
  /** 바로 저장. 저장되면 true (실패하면 App 이 되돌리고 알린다) */
  onChangePrefs: (patch: PrefsPatch) => Promise<boolean>;
  /** 값이 바뀌면 모듈 목록을 다시 받는다 (사이드바에서 순서를 바꾼 뒤) */
  modulesRevision: number;
  /** 모듈을 켜고 끄거나 순서를 바꿨다 — 사이드바·홈도 다시 받게 */
  onModulesChanged: () => void;
  account: { email: string; name: string | null; isAdmin: boolean };
  /** 비밀번호 바꾸기 화면으로 (#change-password) */
  onChangePassword: () => void;
  /** 싱글 사인온에 갔다 온 결과 (연결됨·본인 확인됨·실패한 이유) */
  ssoNotice: SsoNotice | null;
}

interface UserModule {
  name: string;
  displayName: string;
  description: string;
  version: string;
  enabled: boolean;
  icon?: string;
}

interface NotificationPref {
  event: string;
  audience: "user" | "admin";
  label: { ko: string; en: string };
  description: { ko: string; en: string };
  enabled: boolean;
}

interface Envelope<T> {
  success: boolean;
  data?: T;
  error?: string;
}

const PREVIEW_AT = new Date("2026-12-23T05:07:00.000Z");
const SAVED_SIGN_MS = 2500;

const MODES: { value: ThemeSetting; icon: IconName; label: string }[] = [
  { value: "light", icon: "sun", label: "themeLight" },
  { value: "dark", icon: "moon", label: "themeDark" },
  { value: "system", icon: "monitor", label: "themeSystem" },
];

/** 함께 담은 글꼴·아이콘·색의 라이선스 전문 (apps/web/public/licenses) */
const LICENSES = [
  { name: "Pretendard", license: "SIL OFL 1.1", file: "Pretendard-OFL.txt" },
  { name: "JetBrains Mono", license: "SIL OFL 1.1", file: "JetBrainsMono-OFL.txt" },
  { name: "Lucide", license: "ISC", file: "Lucide-ISC.txt" },
  { name: "Radix Colors", license: "MIT", file: "Radix-Colors-MIT.txt" },
];

async function callApi<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await apiFetch(path, init);
  const json = (await res.json()) as Envelope<T>;
  if (!res.ok || !json.success || json.data === undefined) throw new Error(json.error ?? `HTTP ${res.status}`);
  return json.data;
}

export function SettingsView({
  tab,
  onTabChange,
  prefs,
  onChangePrefs,
  modulesRevision,
  onModulesChanged,
  account,
  onChangePassword,
  ssoNotice,
}: SettingsViewProps) {
  const { t } = useTranslation();
  const { toast } = useToast();
  const [saved, setSaved] = useState(false);
  const savedTimer = useRef<number | undefined>(undefined);

  const showSaved = useCallback(() => {
    window.clearTimeout(savedTimer.current);
    setSaved(true);
    savedTimer.current = window.setTimeout(() => setSaved(false), SAVED_SIGN_MS);
  }, []);
  useEffect(() => () => window.clearTimeout(savedTimer.current), []);

  const showFailed = useCallback(
    (err: unknown) => toast({ variant: "error", message: t("settings.saveFailed", { error: (err as Error).message }) }),
    [toast, t],
  );

  const change = (patch: PrefsPatch) => {
    setSaved(false);
    void onChangePrefs(patch).then((ok) => { if (ok) showSaved(); });
  };

  return (
    <div className="settings-page">
      <PageHeader
        title={t("settings.title")}
        description={t("settings.subtitle")}
        actions={
          <span className="settings-saved" role="status">
            {saved && <><Icon name="check" size="sm" />{t("settings.saved")}</>}
          </span>
        }
      />
      <Tabs
        label={t("settings.title")}
        items={SETTINGS_TABS.map((id) => ({ id, label: t(`settings.tabs.${id}`) }))}
        value={tab}
        onChange={onTabChange}
      >
        {tab === "general" && <GeneralTab prefs={prefs} onChange={change} />}
        {tab === "account" && (
          <>
            <SettingsSection id="account" title={t("settings.account.label")} description={t("settings.account.desc")}>
              <ul className="settings-card">
                <SettingsRow
                  icon="user"
                  label={account.email}
                  hint={[account.name, t(account.isAdmin ? "settings.account.admin" : "settings.account.user")].filter(Boolean).join(" · ")}
                />
                <SettingsRow icon="key-round" label={t("settings.account.password")} hint={t("settings.account.changePasswordHint")}>
                  <Button type="button" size="sm" onClick={onChangePassword}>{t("settings.account.changePassword")}</Button>
                </SettingsRow>
              </ul>
            </SettingsSection>
            <PasskeySection />
            <SsoSection notice={ssoNotice} />
          </>
        )}
        {tab === "modules" && (
          <ModulesTab revision={modulesRevision} onChanged={onModulesChanged} onSaved={showSaved} onFailed={showFailed} />
        )}
        {tab === "notifications" && <NotificationsTab language={prefs.language} onSaved={showSaved} onFailed={showFailed} />}
        {tab === "about" && <AboutTab />}
      </Tabs>
    </div>
  );
}

// ── 일반 ────────────────────────────────────────────────────────

function GeneralTab({ prefs, onChange }: { prefs: ServerPrefs; onChange: (patch: PrefsPatch) => void }) {
  const { t } = useTranslation();
  const currency = prefs.currency ?? "KRW";
  const mode = prefs.theme ?? "system";
  const tzList = useMemo(() => timezoneOptions(prefs.timezone), [prefs.timezone]);
  const preview = useMemo(() => {
    const locale = localeFor(prefs.language);
    try {
      const when = new Intl.DateTimeFormat(locale, {
        year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false,
        timeZone: prefs.timezone ?? deviceTimezone(),
      }).format(PREVIEW_AT);
      const digits = currency === "KRW" || currency === "JPY" ? 0 : 2;
      const money = new Intl.NumberFormat(locale, {
        style: "currency", currency, minimumFractionDigits: digits, maximumFractionDigits: digits,
      }).format(12345);
      return `${when} · ${money}`;
    } catch {
      return `${PREVIEW_AT.toISOString()} · 12345 ${currency}`;
    }
  }, [prefs.language, prefs.timezone, currency]);

  return (
    <>
      <SettingsSection id="display" title={t("settings.preference.display")} description={t("settings.preference.displayDesc")}>
        <fieldset className="settings-modes">
          <legend className="settings-hidden">{t("settings.preference.mode")}</legend>
          {MODES.map((m) => (
            <label key={m.value} className="settings-mode">
              <input
                type="radio"
                name="settings-mode"
                value={m.value}
                checked={mode === m.value}
                onChange={() => onChange({ theme: m.value })}
              />
              <Icon name={m.icon} size="lg" />
              <span>{t(`settings.preference.${m.label}`)}</span>
              <Icon name="check" size="sm" className="settings-mode-check" />
            </label>
          ))}
        </fieldset>
        <ul className="settings-card">
          <SettingsRow label={t("settings.preference.theme")} htmlFor="settings-theme" hint={t("settings.preference.themeHint")}>
            <Select
              id="settings-theme" aria-describedby="settings-theme-hint"
              value={prefs.themeName ?? "fieldstack"}
              onChange={(e) => onChange({ themeName: e.target.value as ThemeName })}
              options={[
                { label: "Fieldstack", value: "fieldstack" },
                { label: t("settings.preference.themeHighContrast"), value: "high-contrast" },
              ]}
            />
          </SettingsRow>
          <SettingsRow label={t("settings.preference.startupRoute")} htmlFor="settings-startup-route">
            <Select
              id="settings-startup-route"
              value={prefs.startupRoute ?? "home"}
              onChange={(e) => onChange({ startupRoute: e.target.value as StartupRoute })}
              options={[
                { label: t("settings.preference.startupHome"), value: "home" },
                { label: t("settings.preference.startupMarketplace"), value: "marketplace" },
              ]}
            />
          </SettingsRow>
        </ul>
      </SettingsSection>

      <SettingsSection id="region" title={t("settings.preference.region")} description={t("settings.preference.regionDesc")}>
        <ul className="settings-card">
          <SettingsRow label={t("settings.preference.language")} htmlFor="settings-language">
            <Select
              id="settings-language"
              value={prefs.language}
              onChange={(e) => onChange({ language: e.target.value === "en" ? "en" : "ko" })}
              options={[
                { label: "한국어", value: "ko" },
                { label: "English", value: "en" },
              ]}
            />
          </SettingsRow>
          <SettingsRow label={t("settings.preference.timezone")} htmlFor="settings-timezone" info={t("settings.preference.timezoneInfo")} hint={t("settings.preference.timezoneHint")}>
            <Select
              id="settings-timezone" aria-describedby="settings-timezone-hint"
              value={prefs.timezone ?? ""}
              onChange={(e) => onChange({ timezone: e.target.value === "" ? null : e.target.value })}
              options={[
                { label: t("settings.preference.timezoneDevice", { tz: deviceTimezone() }), value: "" },
                ...tzList.map((z) => ({ label: z, value: z })),
              ]}
            />
          </SettingsRow>
          <SettingsRow label={t("settings.preference.currency")} htmlFor="settings-currency" info={t("settings.preference.currencyInfo")} hint={t("settings.preference.currencyHint")}>
            <Select
              id="settings-currency" aria-describedby="settings-currency-hint"
              value={currency}
              onChange={(e) => onChange({ currency: e.target.value as CurrencyCode })}
              options={CURRENCY_CODES.map((c) => ({ label: c, value: c }))}
            />
          </SettingsRow>
          <SettingsRow label={t("settings.preference.preview")}>
            <span className="settings-preview" data-testid="settings-preview">{preview}</span>
          </SettingsRow>
        </ul>
      </SettingsSection>
    </>
  );
}

// ── 모듈 ────────────────────────────────────────────────────────

interface SaveSigns {
  onSaved: () => void;
  onFailed: (err: unknown) => void;
}

function ModulesTab({ revision, onChanged, onSaved, onFailed }: SaveSigns & { revision: number; onChanged: () => void }) {
  const { t } = useTranslation();
  const [modules, setModules] = useState<UserModule[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const busy = useRef(false);

  const handlers = { onChanged, onSaved, onFailed };
  const latest = useRef(handlers);
  latest.current = handlers;
  const saverRef = useRef<OrderSaver<ServerPrefs> | null>(null);
  saverRef.current ??= new OrderSaver<ServerPrefs>({
    save: async (moduleOrder) => {
      try {
        return await savePrefs({ moduleOrder });
      } catch (err) {
        latest.current.onFailed(err);
        throw err;
      }
    },
    onSaved: () => {
      latest.current.onSaved();
      latest.current.onChanged();
    },
    onFailed: (order) => setModules((prev) => prev && sortByOrder(prev, order)),
  });
  const saver = saverRef.current;

  useEffect(() => {
    let alive = true;
    callApi<{ modules: UserModule[] }>("/core/modules/me")
      .then(({ modules: list }) => {
        if (!alive || saver.busy) return;
        // 꺼 둔 모듈은 순서가 없어 맨 아래에
        setModules([...list.filter((m) => m.enabled), ...list.filter((m) => !m.enabled)]);
        saver.setSaved(list.filter((m) => m.enabled).map((m) => m.name));
        setLoadError(null);
      })
      .catch((err: Error) => { if (alive) setLoadError(err.message); });
    return () => { alive = false; };
  }, [revision, saver]);

  const reorder = (names: string[]) => {
    setModules((prev) => prev && sortByOrder(prev, names));
    void saver.push(names);
  };

  // 서버는 "뒤집기"만 받는다 — 답이 오기 전에 또 누른 것은 보내지 않는다
  const toggle = async (name: string, enabled: boolean) => {
    if (busy.current) return;
    busy.current = true;
    const set = (value: boolean) => setModules((prev) => prev && prev.map((m) => (m.name === name ? { ...m, enabled: value } : m)));
    set(enabled);
    try {
      const result = await callApi<{ enabled: boolean }>(`/core/modules/${name}/toggle`, { method: "PATCH" });
      set(result.enabled);
      onSaved();
      onChanged(); // 끈 모듈은 순서에서 빠지고 다시 켠 모듈은 맨 아래로 — 목록을 다시 받는다
    } catch (err) {
      set(!enabled);
      onFailed(err);
    } finally {
      busy.current = false;
    }
  };

  if (!modules) return loadError ? <Alert variant="error">{loadError}</Alert> : <Spinner />;
  return (
    <SettingsSection
      id="modules"
      title={t("settings.modules.label")}
      info={{ about: t("settings.moduleOrder.infoAbout"), text: t("settings.moduleOrder.info") }}
      description={t("settings.moduleOrder.hint")}
    >
      {modules.length === 0 ? (
        <p className="settings-empty">{t("settings.modules.none")}</p>
      ) : (
        <ModuleOrderList
          items={modules.map((m) => ({
            name: m.name,
            label: t(m.displayName, { defaultValue: m.name }),
            icon: toIconName(m.icon),
            description: m.description ? t(m.description, { defaultValue: m.description }) : undefined,
            fixed: !m.enabled,
          }))}
          onChange={reorder}
          renderEnd={(item) => (
            <Switch
              className="settings-switch"
              label={t("settings.modules.use", { name: item.label })}
              checked={!item.fixed}
              onChange={(v) => void toggle(item.name, v)}
            />
          )}
        />
      )}
    </SettingsSection>
  );
}

// ── 알림 ────────────────────────────────────────────────────────

function NotificationsTab({ language, onSaved, onFailed }: SaveSigns & { language: "ko" | "en" }) {
  const { t } = useTranslation();
  const [items, setItems] = useState<NotificationPref[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const busy = useRef(new Set<string>());

  useEffect(() => {
    let alive = true;
    callApi<{ prefs: NotificationPref[] }>("/core/notifications/prefs")
      .then((data) => { if (alive) setItems(data.prefs); })
      .catch((err: Error) => { if (alive) setLoadError(err.message); });
    return () => { alive = false; };
  }, []);

  const toggle = async (event: string, enabled: boolean) => {
    if (busy.current.has(event)) return;
    busy.current.add(event);
    const set = (value: boolean) => setItems((prev) => prev && prev.map((p) => (p.event === event ? { ...p, enabled: value } : p)));
    set(enabled);
    try {
      await callApi("/core/notifications/prefs", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prefs: [{ event, enabled }] }),
      });
      onSaved();
    } catch (err) {
      set(!enabled);
      onFailed(err);
    } finally {
      busy.current.delete(event);
    }
  };

  if (!items) return loadError ? <Alert variant="error">{loadError}</Alert> : <Spinner />;
  if (items.length === 0) return <p className="settings-empty">{t("notifications.prefsNone")}</p>;
  return (
    <>
      {([["user", "prefsUser"], ["admin", "prefsAdmin"]] as const).map(([audience, title]) => {
        const list = items.filter((p) => p.audience === audience);
        if (list.length === 0) return null;
        return (
          <SettingsSection key={audience} id={`notify-${audience}`} title={t(`notifications.${title}`)} description={t("notifications.prefsHint")}>
            <ul className="settings-card">
              {list.map((p) => (
                <SettingsRow key={p.event} label={p.label[language]} htmlFor={`notify-${p.event}`} hint={p.description[language]}>
                  <Switch id={`notify-${p.event}`} checked={p.enabled} onChange={(v) => void toggle(p.event, v)} />
                </SettingsRow>
              ))}
            </ul>
          </SettingsSection>
        );
      })}
    </>
  );
}

// ── 앱 정보 ──────────────────────────────────────────────────────

function AboutTab() {
  const { t } = useTranslation();
  const [version, setVersion] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    fetch("/health")
      .then((r) => r.json())
      .then((json: { version?: string }) => { if (alive) setVersion(json.version ?? null); })
      .catch(() => { /* 버전만 비워 둔다 */ });
    return () => { alive = false; };
  }, []);

  return (
    <>
      <SettingsSection id="app" title="Fieldstack" description={t("settings.about.desc")}>
        <ul className="settings-card">
          <SettingsRow label={t("settings.about.version")}>
            <span className="settings-value">{version ?? "–"}</span>
          </SettingsRow>
        </ul>
      </SettingsSection>
      <SettingsSection id="licenses" title={t("settings.about.licenses")} description={t("settings.about.licensesDesc")}>
        <ul className="settings-card">
          {LICENSES.map((l) => (
            <SettingsRow key={l.name} label={l.name} hint={l.license}>
              <a
                className="settings-link"
                href={`/licenses/${l.file}`}
                target="_blank"
                rel="noopener noreferrer"
                aria-label={t("settings.about.viewNamed", { name: l.name })}
              >
                {t("settings.about.view")}
                <Icon name="external-link" size="sm" />
              </a>
            </SettingsRow>
          ))}
        </ul>
      </SettingsSection>
      {/* 모듈이 밝혀야 하는 것 (미디어의 정보 출처) */}
      <Suspense fallback={<Spinner />}>
        {Object.entries(MODULE_REGISTRY).map(([name, { about: About }]) => About && <About key={name} />)}
      </Suspense>
    </>
  );
}
