import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { Alert, Button, Checkbox, Spinner } from "@fieldstack/controls";

import { formatDateTime } from "../../../apps/web/src/lib/displayPrefs";

import { KIND_LABEL, LINK_TYPE_LABEL, OWNED_TYPE_LABEL, STATUS_LABEL, entryName, mainTitle, type WatchStatus } from "./api";
import { t } from "./i18n";
import { importApi } from "./importApi";

import { IMPORT_MAX_BYTES } from "../types/import";
import type {
  ImportApplyResult,
  ImportChange,
  ImportHistory,
  ImportHistoryItem,
  ImportPreview,
  ImportPreviewItem,
  ImportUnsupported,
} from "../types/import";

// ── 노션 가져오기 (#media/import) ─────────────────────────────────────
// 파일 고르기 → 미리보기(신규·중복 후보·충돌·확인 필요 + 원문) → 고른 것만 저장 → 결과. 아래에 이력.

type Filter = "all" | "new" | "duplicate" | "conflict" | "unresolved" | "unchanged" | "unsupported";
const FILTERS: Filter[] = ["all", "new", "duplicate", "conflict", "unresolved", "unchanged", "unsupported"];

const unresolvedOf = (i: ImportPreviewItem) => i.notes.filter((n) => n.level === "unresolved");
const matchesFilter = (i: ImportPreviewItem, f: Filter) => f === "all" || (f === "unresolved" ? unresolvedOf(i).length > 0 : i.classification === f);

export function MediaImport({ onBack }: { onBack: () => void }) {
  const fileRef = useRef<HTMLInputElement>(null);
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [filter, setFilter] = useState<Filter>("all");
  const [busy, setBusy] = useState<"read" | "save" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ImportApplyResult | null>(null);

  const read = async (file: File) => {
    setBusy("read");
    setError(null);
    setResult(null);
    try {
      if (file.size > IMPORT_MAX_BYTES) throw new Error(t("import.error.FILE_TOO_LARGE"));
      const p = await importApi.preview(file);
      setPreview(p);
      setPicked(new Set(p.items.filter((i) => i.selected).map((i) => i.key)));
      setFilter("all");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
      if (fileRef.current) fileRef.current.value = ""; // 같은 파일을 다시 고를 수 있게
    }
  };

  const save = async () => {
    if (!preview) return;
    setBusy("save");
    setError(null);
    try {
      setResult(await importApi.apply(preview.importId, [...picked]));
      setPreview(null);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="media-page">
      <button type="button" className="media-back" onClick={onBack}>
        {t("detail.back")}
      </button>
      <div className="media-header">
        <h2>{t("import.title")}</h2>
      </div>

      <input
        ref={fileRef}
        type="file"
        accept=".zip,application/zip"
        hidden
        aria-label={t("import.choose")}
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) void read(file);
        }}
      />

      {error && (
        <Alert variant="error" onClose={() => setError(null)}>
          {error}
        </Alert>
      )}
      {result && <ResultPanel result={result} />}

      {preview ? (
        <PreviewPanel
          preview={preview}
          filter={filter}
          onFilter={setFilter}
          picked={picked}
          onPick={setPicked}
          saving={busy === "save"}
          onSave={() => void save()}
          onCancel={() => setPreview(null)}
        />
      ) : (
        <>
          <section className="media-section media-import-start">
            <p>{t("import.intro")}</p>
            <p className="media-hint">{t("import.howTo")}</p>
            <p className="media-hint">{t("import.formats")}</p>
            <Button variant="primary" loading={busy === "read"} onClick={() => fileRef.current?.click()}>
              {busy === "read" ? t("import.reading") : t("import.choose")}
            </Button>
          </section>
          {/* 저장하고 나면 새 이력이 보이게 다시 읽는다 */}
          <HistoryPanel key={result?.historyId ?? "start"} />
        </>
      )}
    </div>
  );
}

function ResultPanel({ result }: { result: ImportApplyResult }) {
  const lines = [
    t("import.result.created", { count: result.created }),
    result.updated > 0 ? t("import.result.updated", { count: result.updated }) : null,
    result.kept > 0 ? t("import.result.kept", { count: result.kept }) : null,
    t("import.result.skipped", { count: result.skipped }),
    result.reviewsKept > 0 ? t("import.result.reviewsKept", { count: result.reviewsKept }) : null,
  ].filter(Boolean);
  return (
    <div className="media-import-result">
      <Alert variant="success" title={t("import.result.title")}>
        {lines.join(" · ")}
      </Alert>
      <a className="media-import-link" href="#media">
        {t("import.result.open")}
      </a>
    </div>
  );
}

interface PreviewProps {
  preview: ImportPreview;
  filter: Filter;
  onFilter: (f: Filter) => void;
  picked: Set<string>;
  onPick: (keys: Set<string>) => void;
  saving: boolean;
  onSave: () => void;
  onCancel: () => void;
}

function PreviewPanel({ preview, filter, onFilter, picked, onPick, saving, onSave, onCancel }: PreviewProps) {
  const { counts } = preview;
  const shown = useMemo(() => preview.items.filter((i) => matchesFilter(i, filter)), [preview, filter]);
  const selectable = shown.filter((i) => i.classification !== "unchanged");
  const chosen = selectable.filter((i) => picked.has(i.key)).length;
  const numberOf = (f: Filter) => (f === "all" ? counts.total : counts[f]);

  const toggle = (keys: string[], on: boolean) => {
    const next = new Set(picked);
    for (const k of keys) {
      if (on) next.add(k);
      else next.delete(k);
    }
    onPick(next);
  };

  return (
    <>
      <p className="media-hint">{t("import.previewOf", { name: preview.fileName })}</p>
      <div className="media-filters" role="group" aria-label={t("import.filterLabel")}>
        {FILTERS.map((f) => (
          <button key={f} type="button" className={`media-chip ${filter === f ? "on" : ""}`} aria-pressed={filter === f} onClick={() => onFilter(f)}>
            {t(`import.filter.${f}`)} {numberOf(f)}
          </button>
        ))}
      </div>
      <p className="media-hint">{t(`import.filterHelp.${filter}`)}</p>

      {filter === "unsupported" ? (
        <ul className="media-import-list">
          {preview.unsupported.map((u, i) => (
            <UnsupportedRow key={i} item={u} />
          ))}
        </ul>
      ) : (
        <>
          {selectable.length > 0 && (
            <Checkbox
              className="media-import-all"
              label={t("import.selectShown", { chosen, total: selectable.length })}
              checked={chosen === selectable.length}
              indeterminate={chosen > 0 && chosen < selectable.length}
              onChange={(e) => toggle(selectable.map((i) => i.key), e.target.checked)}
            />
          )}
          {shown.length === 0 && <p className="media-hint">{t("import.none")}</p>}
          <ul className="media-import-list">
            {shown.map((i) => (
              <PreviewRow key={i.key} item={i} checked={picked.has(i.key)} onCheck={(on) => toggle([i.key], on)} />
            ))}
          </ul>
        </>
      )}

      <div className="media-import-bar">
        <span>{t("import.pickedCount", { count: picked.size })}</span>
        <Button variant="ghost" size="sm" disabled={saving} onClick={onCancel}>
          {t("cancel")}
        </Button>
        <Button variant="primary" loading={saving} disabled={picked.size === 0} onClick={onSave}>
          {t("import.save")}
        </Button>
      </div>
    </>
  );
}

function PreviewRow({ item, checked, onCheck }: { item: ImportPreviewItem; checked: boolean; onCheck: (on: boolean) => void }) {
  const [open, setOpen] = useState(false);
  const title = mainTitle(item);
  const unresolved = unresolvedOf(item).length;
  return (
    <li className={`media-import-item ic-${item.classification}`}>
      <Checkbox
        aria-label={t("import.pick", { title })}
        checked={checked}
        disabled={item.classification === "unchanged"}
        onChange={(e) => onCheck(e.target.checked)}
      />
      <div className="media-import-body">
        <div className="media-card-title">
          <span className="media-card-name">{title}</span>
          <span className="media-badge">{KIND_LABEL[item.kind]}</span>
          <span className={`media-import-class ic-${item.classification}`}>{t(`import.class.${item.classification}`)}</span>
          {unresolved > 0 && <span className="media-import-class ic-unresolved">{t("import.unresolvedCount", { count: unresolved })}</span>}
          {item.importedBefore && <span className="media-badge">{t("import.importedBefore")}</span>}
        </div>
        <div className="media-card-sub">{item.section}</div>
        <div className="media-card-entries">
          {item.entries.map((e) => (
            <span key={e.key} className={`media-entry-chip ${e.uncertain ? "" : `st-${e.status}`}`}>
              {entryName(e)} · {e.uncertain ? t("import.statusUnknown") : STATUS_LABEL[e.status]}
              {e.runs.length > 1 ? ` ×${e.runs.length}` : ""}
            </span>
          ))}
        </div>
        {item.matches.length > 0 && item.classification === "duplicate" && (
          <p className="media-hint">
            {t("import.sameTitle")}{" "}
            {item.matches.map((m, i) => (
              <span key={i}>
                {i > 0 && ", "}
                {m.workId ? (
                  <a className="media-import-link" href={`#media/${m.workId}`} target="_blank" rel="noreferrer">
                    {m.title}
                  </a>
                ) : (
                  t("import.inFile", { title: m.title, section: m.section ?? "" })
                )}
              </span>
            ))}
          </p>
        )}
        {item.changes.length > 0 && (
          <ul className="media-import-changes">
            {item.changes.map((c, i) => (
              <ChangeRow key={i} change={c} />
            ))}
          </ul>
        )}
        <button type="button" className="media-link-btn" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? t("import.hideDetail") : t("import.showDetail")}
        </button>
        {open && <ItemDetail item={item} />}
      </div>
    </li>
  );
}

function ChangeRow({ change }: { change: ImportChange }) {
  const name = change.label ? `${t(`import.field.${change.field}`)} (${change.label})` : t(`import.field.${change.field}`);
  const show = (v: string | null) => (v !== null && change.field !== "review" ? STATUS_LABEL[v as WatchStatus] : v);
  return (
    <li>
      <span className={`media-import-action ia-${change.action}`}>
        {name}: {change.reason ? t(`import.keep.${change.reason}`) : t(`import.action.${change.action}`)}
      </span>
      {change.current !== null && (
        <p className="media-import-raw">
          {t("import.inApp")}: {show(change.current)}
        </p>
      )}
      {change.incoming !== null && (
        <p className="media-import-raw">
          {t("import.inNotion")}: {show(change.incoming)}
        </p>
      )}
    </li>
  );
}

function ItemDetail({ item }: { item: ImportPreviewItem }) {
  const runs = item.entries.filter((e) => e.memo || e.runs.some((r) => r.memo || r.finishedOn || r.startedOn || r.lastEpisode !== null));
  return (
    <div className="media-import-detail">
      {item.notes.length > 0 && (
        <ul className="media-import-notes">
          {item.notes.map((n, i) => (
            <li key={i} className={`in-${n.level}`}>
              {t(`import.note.${n.code}`)}
              <span className="media-import-raw">{n.text}</span>
            </li>
          ))}
        </ul>
      )}
      <dl className="media-titles">
        {item.titleJa && item.titleKo && <Field name={t("form.titleJa")} value={item.titleJa} />}
        {item.titleEn && item.titleKo && <Field name={t("form.titleEn")} value={item.titleEn} />}
        {item.categories.length > 0 && <Field name={t("categories.title")} value={item.categories.join(", ")} />}
        {runs.map((e) => (
          <Field
            key={e.key}
            name={entryName(e)}
            value={[
              ...e.runs.map((r, i) =>
                [
                  t("detail.runN", { n: i + 1 }),
                  r.lastEpisode !== null ? t("progress.ep", { ep: r.lastEpisode }) : t("progress.unknown"),
                  r.startedOn || r.finishedOn ? `${r.startedOn ?? "?"} ~ ${r.finishedOn ?? "?"}` : t("import.dateUnknown"),
                  r.memo,
                ]
                  .filter(Boolean)
                  .join(" · "),
              ),
              e.memo,
            ]
              .filter(Boolean)
              .join("\n")}
          />
        ))}
        {item.reviews.map((r) => (
          <Field key={r.key} name={t("detail.review")} value={r.body} />
        ))}
        {item.owned.map((o, i) => (
          <Field
            key={i}
            name={OWNED_TYPE_LABEL[o.itemType]}
            value={[o.label, o.quantity !== null ? t("detail.quantity", { count: o.quantity }) : t("detail.quantityUnknown"), t(o.owned ? "detail.ownedYes" : "detail.ownedNo"), o.store, o.memo]
              .filter(Boolean)
              .join(" · ")}
          />
        ))}
        {item.links.map((l, i) => (
          <Field key={i} name={LINK_TYPE_LABEL[l.linkType]} value={[l.label, l.version, l.url].filter(Boolean).join(" · ")} />
        ))}
        {item.memo && <Field name={t("form.memo")} value={item.memo} />}
      </dl>
      <h4>{t("import.raw")}</h4>
      <pre className="media-import-pre">{item.raw}</pre>
    </div>
  );
}

function Field({ name, value }: { name: string; value: string }) {
  return (
    <>
      <dt>{name}</dt>
      <dd>{value}</dd>
    </>
  );
}

function UnsupportedRow({ item }: { item: ImportUnsupported }) {
  return (
    <li className="media-import-item">
      <div className="media-import-body">
        <div className="media-card-title">
          <span className="media-card-name">{item.title || t(`import.skip.${item.reason}`)}</span>
          <span className="media-badge">{t("import.countItems", { count: item.count })}</span>
        </div>
        <div className="media-card-sub">{[t(`import.skip.${item.reason}`), item.section].filter(Boolean).join(" · ")}</div>
        {item.raw && (
          <details>
            <summary className="media-link-btn">{t("import.raw")}</summary>
            <pre className="media-import-pre">{item.raw}</pre>
          </details>
        )}
      </div>
    </li>
  );
}

function HistoryPanel() {
  const [list, setList] = useState<ImportHistory[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [items, setItems] = useState<ImportHistoryItem[] | null>(null);

  useEffect(() => {
    importApi.history().then(setList, (e: Error) => setError(e.message));
  }, []);

  const show = useCallback(
    async (id: string) => {
      setItems(null);
      if (open === id) return setOpen(null);
      setOpen(id);
      try {
        setItems(await importApi.historyItems(id));
      } catch (e) {
        setError((e as Error).message);
        setOpen(null);
      }
    },
    [open],
  );

  return (
    <section className="media-section">
      <h3 className="media-section-title">{t("import.history")}</h3>
      {error && <Alert variant="error">{error}</Alert>}
      {list === null && !error && <Spinner />}
      {list?.length === 0 && <p className="media-hint">{t("import.noHistory")}</p>}
      <ul className="media-import-list">
        {list?.map((h) => (
          <li key={h.id} className="media-import-item">
            <div className="media-import-body">
              <div className="media-card-title">
                <span className="media-card-name">{formatDateTime(h.createdAt)}</span>
                <span className="media-card-sub">{h.fileName}</span>
              </div>
              <div className="media-card-sub">
                {[
                  t("import.result.created", { count: h.created }),
                  t("import.result.updated", { count: h.updated }),
                  t("import.result.kept", { count: h.kept }),
                  t("import.result.skipped", { count: h.skipped }),
                ].join(" · ")}
              </div>
              <button type="button" className="media-link-btn" aria-expanded={open === h.id} onClick={() => void show(h.id)}>
                {open === h.id ? t("import.hideDetail") : t("import.showItems")}
              </button>
              {open === h.id && (items === null ? <Spinner /> : <HistoryItems items={items} />)}
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

function HistoryItems({ items }: { items: ImportHistoryItem[] }) {
  return (
    <ul className="media-import-changes">
      {items.map((i) => (
        <li key={i.sourceRef}>
          {i.workId ? (
            <a className="media-import-link" href={`#media/${i.workId}`}>
              {i.title}
            </a>
          ) : (
            <span>
              {i.title} ({t("import.deletedWork")})
            </span>
          )}{" "}
          · {t(`import.itemResult.${i.result}`)}
          {i.raw && (
            <details>
              <summary className="media-link-btn">{t("import.raw")}</summary>
              <pre className="media-import-pre">{i.raw}</pre>
            </details>
          )}
        </li>
      ))}
    </ul>
  );
}
