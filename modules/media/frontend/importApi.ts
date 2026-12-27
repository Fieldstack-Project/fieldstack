import { apiFetch } from "../../../apps/web/src/lib/apiFetch";
import { t } from "./i18n";

import type { ImportApplyResult, ImportBookTarget, ImportHistory, ImportHistoryItem, ImportPreview } from "../types/import";

const BASE = "/api/media/import";

/** 서버의 code 를 지금 언어의 문장으로 (모르는 code 면 서버 문장) */
async function send<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await apiFetch(BASE + path, init);
  const text = await res.text();
  let json: { success: boolean; data?: T; code?: string; error?: string };
  try {
    json = JSON.parse(text) as typeof json;
  } catch {
    json = { success: false };
  }
  if (!res.ok || !json.success) {
    const fallback = json.error ?? t("requestFailed", { status: res.status });
    throw new Error(json.code ? t(`import.error.${json.code}`, { defaultValue: fallback }) : fallback);
  }
  return json.data as T;
}

export const importApi = {
  preview: (file: File) =>
    send<ImportPreview>("/notion/preview", {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream", "X-Filename": encodeURIComponent(file.name) },
      body: file,
    }),
  apply: (importId: string, keys: string[], bookTargets: Record<string, ImportBookTarget>) =>
    send<ImportApplyResult>("/notion/apply", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ importId, keys, bookTargets }),
    }),
  history: () => send<ImportHistory[]>("/history"),
  historyItems: (id: string) => send<ImportHistoryItem[]>(`/history/${id}`),
};
