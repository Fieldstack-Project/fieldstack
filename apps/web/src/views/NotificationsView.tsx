import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import { Alert, Button, Switch } from "@fieldstack/controls";

import { apiFetch } from "../lib/apiFetch";
import { formatDateTime, useDisplayPrefs } from "../lib/displayPrefs";

import "../styles/notifications.css";

// ── 알림함 (단계 13) ─────────────────────────────────────────────
// 앱 안에만 남는 알림. 개인 알림과 관리자 알림(백업 실패 등)을 나눠 보고, 읽음·지우기를 한다.

export interface NotificationItem {
  id: string;
  audience: "user" | "admin";
  event: string;
  level: "info" | "ok" | "warn" | "error";
  title: string;
  body: string;
  link: string | null;
  source: string;
  createdAt: string;
  readAt: string | null;
}

interface ListResponse {
  items: NotificationItem[];
  unread: { total: number; admin: number };
  isAdmin: boolean;
}

type Filter = "all" | "user" | "admin";

interface NotificationsViewProps {
  onUnreadChange: (count: number) => void;
  onOpenSettings: () => void;
}

export function NotificationsView({ onUnreadChange, onOpenSettings }: NotificationsViewProps) {
  const { t } = useTranslation();
  useDisplayPrefs();
  const [filter, setFilter] = useState<Filter>("all");
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [data, setData] = useState<ListResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const qs = new URLSearchParams();
      if (filter !== "all") qs.set("audience", filter);
      if (unreadOnly) qs.set("unread", "1");
      const query = qs.toString();
      const res = await apiFetch(`/core/notifications${query ? `?${query}` : ""}`);
      const json = (await res.json()) as { success: boolean; data?: ListResponse; error?: string };
      if (!json.success || !json.data) throw new Error(json.error ?? `HTTP ${res.status}`);
      setData(json.data);
      setError(null);
      onUnreadChange(json.data.unread.total);
    } catch {
      setError(t("notifications.loadFailed"));
    }
  }, [filter, unreadOnly, onUnreadChange, t]);

  useEffect(() => {
    void load();
  }, [load]);

  const act = async (path: string, init: RequestInit) => {
    setBusy(true);
    try {
      await apiFetch(path, init);
    } finally {
      setBusy(false);
      await load();
    }
  };

  const json = (body: unknown): RequestInit => ({
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

  const open = async (item: NotificationItem) => {
    if (!item.readAt) await apiFetch("/core/notifications/read", json({ ids: [item.id] })).catch(() => undefined);
    if (item.link) window.location.hash = item.link.slice(1);
    else await load();
  };

  const items = data?.items ?? [];
  const isAdmin = data?.isAdmin ?? false;

  return (
    <div className="notify-page">
      <header className="notify-header">
        <div className="notify-heading">
          <h1 className="notify-title">{t("notifications.title")}</h1>
          <p className="notify-subtitle">{t("notifications.subtitle")}</p>
        </div>
        <div className="notify-actions">
          <Button size="sm" type="button" disabled={busy || (data?.unread.total ?? 0) === 0} onClick={() => void act("/core/notifications/read", json({}))}>
            {t("notifications.markAllRead")}
          </Button>
          <Button size="sm" type="button" disabled={busy} onClick={() => void act("/core/notifications/clear", json({ which: "read" }))}>
            {t("notifications.clearRead")}
          </Button>
          <Button size="sm" type="button" onClick={onOpenSettings}>
            {t("notifications.settings")}
          </Button>
        </div>
      </header>

      <div className="notify-filters">
        <div className="notify-tabs" role="tablist">
          {(["all", "user", ...(isAdmin ? (["admin"] as const) : [])] as Filter[]).map((f) => (
            <button
              key={f}
              type="button"
              role="tab"
              aria-selected={filter === f}
              className="notify-tab"
              data-active={filter === f ? "" : undefined}
              onClick={() => setFilter(f)}
            >
              {t(f === "all" ? "notifications.filterAll" : f === "user" ? "notifications.filterUser" : "notifications.filterAdmin")}
              {f === "admin" && (data?.unread.admin ?? 0) > 0 && <span className="notify-count">{data?.unread.admin}</span>}
            </button>
          ))}
        </div>
        <Switch id="notify-unread-only" checked={unreadOnly} onChange={setUnreadOnly} label={t("notifications.unreadOnly")} />
      </div>

      {error && <Alert variant="error">{error}</Alert>}

      {data && items.length === 0 && (
        <p className="notify-empty">{unreadOnly ? t("notifications.emptyUnread") : t("notifications.empty")}</p>
      )}

      <ul className="notify-list">
        {items.map((item) => (
          <li key={item.id} className="notify-item" data-level={item.level} data-unread={item.readAt ? undefined : ""}>
            <span className="notify-dot" aria-hidden="true" />
            <div className="notify-body">
              <div className="notify-item-head">
                <p className="notify-item-title">{item.title}</p>
                {item.audience === "admin" && <span className="notify-badge">{t("notifications.adminBadge")}</span>}
              </div>
              {item.body && <p className="notify-item-text">{item.body}</p>}
              <p className="notify-item-meta">
                <time dateTime={item.createdAt}>{formatDateTime(item.createdAt)}</time>
              </p>
              <div className="notify-item-actions">
                {item.link && (
                  <Button size="sm" type="button" variant="primary" onClick={() => void open(item)}>
                    {t("notifications.open")}
                  </Button>
                )}
                {item.readAt ? (
                  <Button size="sm" type="button" disabled={busy} onClick={() => void act(`/core/notifications/${item.id}/unread`, { method: "POST" })}>
                    {t("notifications.markUnread")}
                  </Button>
                ) : (
                  <Button size="sm" type="button" disabled={busy} onClick={() => void act("/core/notifications/read", json({ ids: [item.id] }))}>
                    {t("notifications.markRead")}
                  </Button>
                )}
                <Button size="sm" type="button" disabled={busy} onClick={() => void act(`/core/notifications/${item.id}`, { method: "DELETE" })}>
                  {t("notifications.remove")}
                </Button>
              </div>
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}
