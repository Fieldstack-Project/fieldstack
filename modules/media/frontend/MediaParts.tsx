import { useEffect, useRef, useState } from "react";

import { Alert, Button, Checkbox, FormField, Input, Modal, Select, Textarea } from "@fieldstack/controls";

import {
  ENTRY_TYPE_LABEL,
  KIND_LABEL,
  STATUS_LABEL,
  mainTitle,
  mediaApi,
  type EntryType,
  type MediaCategory,
  type MediaWorkDetail,
  type MediaWorkSummary,
  type WatchStatus,
  type WorkKind,
} from "./api";
import { t } from "./i18n";

// ── 포스터 (로그인 토큰이 필요해 받아서 blob 주소로) ────────────────────

/** load 가 준 blob 주소의 그림. load 가 없거나 받지 못하면 empty 를 넣은 빈 자리. version 이 바뀌면 다시 받는다 */
export function BlobImg({ load, version, alt, empty, className = "" }: { load: (() => Promise<string | null>) | null; version: string; alt: string; empty: string; className?: string }) {
  const [url, setUrl] = useState<string | null>(null);
  // 화면에 가까워질 때만 받는다 (작품이 많은 목록에서 포스터를 한꺼번에 받지 않게)
  const [near, setNear] = useState(false);
  const holder = useRef<HTMLDivElement>(null);
  const loadRef = useRef(load);
  loadRef.current = load;
  useEffect(() => {
    const el = holder.current;
    if (near || !el) return;
    const seen = new IntersectionObserver((list) => list.some((x) => x.isIntersecting) && setNear(true), { rootMargin: "300px" });
    seen.observe(el);
    return () => seen.disconnect();
  }, [near]);
  useEffect(() => {
    setUrl(null);
    if (!near || !loadRef.current) return;
    let alive = true;
    let made: string | null = null;
    loadRef
      .current()
      .then((u) => {
        made = u;
        if (alive) setUrl(u);
        else if (u) URL.revokeObjectURL(u);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
      if (made) URL.revokeObjectURL(made);
    };
  }, [version, near]);
  if (!url) return <div ref={holder} className={`media-poster media-poster-empty ${className}`} aria-hidden="true">{empty}</div>;
  return <img className={`media-poster ${className}`} src={url} alt={alt} />;
}

/** 작품의 포스터 — 없으면 종류 그림이 있는 빈 자리 */
export function WorkPoster({ work, className = "" }: { work: MediaWorkSummary; className?: string }) {
  return (
    <BlobImg
      load={work.hasPoster ? () => mediaApi.posterUrl(work.id) : null}
      version={`${work.id}:${work.posterVersion ?? ""}`}
      alt={t("posterAlt", { title: mainTitle(work) })}
      empty={work.kind === "movie" ? "🎞" : "📺"}
      className={className}
    />
  );
}

// ── 되돌리기 띠 (빠른 기록 뒤 몇 초 동안) ──────────────────────────────

export interface UndoState {
  entryId: string;
  message: string;
  /** 더 되돌릴 기록이 있는지 (되돌린 뒤에도 그 앞 기록을 한 번 더 되돌릴 수 있음) */
  canUndo: boolean;
}

export function UndoBar({ state, onUndo, onClose }: { state: UndoState | null; onUndo: (entryId: string) => void; onClose: () => void }) {
  useEffect(() => {
    if (!state) return;
    const timer = setTimeout(onClose, 8000);
    return () => clearTimeout(timer);
  }, [state, onClose]);
  if (!state) return null;
  return (
    <div className="media-undo-bar" role="status" aria-live="polite">
      <span className="media-undo-msg">{state.message}</span>
      {state.canUndo && (
        <button type="button" className="media-undo-btn" onClick={() => onUndo(state.entryId)}>
          {t("undo")}
        </button>
      )}
      <button type="button" className="media-undo-close" onClick={onClose} aria-label={t("close")}>
        ✕
      </button>
    </div>
  );
}

// ── 쉼표·줄바꿈으로 나눈 목록 ──────────────────────────────────────────

export function splitList(text: string): string[] {
  return text
    .split(/[,\n]/)
    .map((s) => s.trim())
    .filter((s) => s !== "");
}

// ── 작품 만들기·고치기 ────────────────────────────────────────────────

interface WorkFormProps {
  open: boolean;
  onClose: () => void;
  categories: MediaCategory[];
  /** 고칠 작품 (없으면 새 작품) */
  work?: MediaWorkDetail | null;
  onSaved: (w: MediaWorkDetail) => void;
}

const statusOptions = () => (Object.keys(STATUS_LABEL) as WatchStatus[]).map((s) => ({ value: s, label: STATUS_LABEL[s] }));

export function WorkFormModal({ open, onClose, categories, work, onSaved }: WorkFormProps) {
  const [kind, setKind] = useState<WorkKind>("series");
  const [titleKo, setTitleKo] = useState("");
  const [titleJa, setTitleJa] = useState("");
  const [titleEn, setTitleEn] = useState("");
  const [aliases, setAliases] = useState("");
  const [tags, setTags] = useState("");
  const [memo, setMemo] = useState("");
  const [cats, setCats] = useState<string[]>([]);
  // 새 작품의 첫 항목
  const [firstLabel, setFirstLabel] = useState(() => t("form.firstLabelSeason"));
  const [firstType, setFirstType] = useState<EntryType>("season");
  const [firstTotal, setFirstTotal] = useState("");
  const [firstStatus, setFirstStatus] = useState<WatchStatus>("planned");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setKind(work?.kind ?? "series");
    setTitleKo(work?.titleKo ?? "");
    setTitleJa(work?.titleJa ?? "");
    setTitleEn(work?.titleEn ?? "");
    setAliases((work?.aliases ?? []).join(", "));
    setTags((work?.tags ?? []).join(", "));
    setMemo(work?.memo ?? "");
    setCats(work?.categoryIds ?? []);
    setFirstLabel(t("form.firstLabelSeason"));
    setFirstType("season");
    setFirstTotal("");
    setFirstStatus("planned");
    setError(null);
  }, [open, work]);

  useEffect(() => {
    if (work) return;
    // 영화를 고르면 첫 항목은 '영화'
    if (kind === "movie") {
      setFirstType("movie");
      setFirstLabel(t("form.firstLabelMovie"));
    } else {
      setFirstType("season");
      setFirstLabel(t("form.firstLabelSeason"));
    }
  }, [kind, work]);

  const save = async () => {
    if (!titleKo.trim() && !titleJa.trim() && !titleEn.trim()) {
      setError(t("form.needTitle"));
      return;
    }
    const total = firstTotal.trim() === "" ? null : Number(firstTotal);
    if (total !== null && (!Number.isInteger(total) || total < 0)) {
      setError(t("form.totalInvalid"));
      return;
    }
    setSaving(true);
    setError(null);
    const body = {
      kind,
      titleKo,
      titleJa,
      titleEn,
      aliases: splitList(aliases),
      tags: splitList(tags),
      memo,
      categoryIds: cats,
    };
    try {
      const saved = work
        ? await mediaApi.updateWork(work.id, body)
        : await mediaApi.createWork({
            ...body,
            entries: [
              {
                entryType: firstType,
                seqNumber: firstType === "season" ? 1 : null,
                label: firstLabel,
                totalEpisodes: total,
                status: firstStatus,
              },
            ],
          });
      onSaved(saved);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={work ? t("form.editWork") : t("form.addWork")}
      size="md"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {t("cancel")}
          </Button>
          <Button variant="primary" loading={saving} onClick={() => void save()}>
            {t("save")}
          </Button>
        </>
      }
    >
      <div className="media-form">
        {error && <Alert variant="error">{error}</Alert>}
        <div className="media-seg" role="radiogroup" aria-label={t("form.kind")}>
          {(["series", "movie"] as WorkKind[]).map((k) => (
            <button key={k} type="button" role="radio" aria-checked={kind === k} className={kind === k ? "on" : ""} onClick={() => setKind(k)}>
              {KIND_LABEL[k]}
            </button>
          ))}
        </div>
        <FormField label={t("form.titleKo")} htmlFor="mw-ko">
          <Input id="mw-ko" value={titleKo} onChange={(e) => setTitleKo(e.target.value)} />
        </FormField>
        <FormField label={t("form.titleJa")} htmlFor="mw-ja">
          <Input id="mw-ja" value={titleJa} onChange={(e) => setTitleJa(e.target.value)} lang="ja" />
        </FormField>
        <FormField label={t("form.titleEn")} htmlFor="mw-en">
          <Input id="mw-en" value={titleEn} onChange={(e) => setTitleEn(e.target.value)} lang="en" />
        </FormField>
        <FormField label={t("form.aliases")} htmlFor="mw-alias" helpText={t("form.aliasesHelp")}>
          <Input id="mw-alias" value={aliases} onChange={(e) => setAliases(e.target.value)} />
        </FormField>
        {!work && (
          <fieldset className="media-fieldset">
            <legend>{t("form.firstEntry")}</legend>
            <div className="media-row2">
              <FormField label={t("form.kind")} htmlFor="mw-ftype">
                <Select
                  id="mw-ftype"
                  value={firstType}
                  onChange={(e) => setFirstType(e.target.value as EntryType)}
                  options={(Object.keys(ENTRY_TYPE_LABEL) as EntryType[]).map((type) => ({ value: type, label: ENTRY_TYPE_LABEL[type] }))}
                />
              </FormField>
              <FormField label={t("form.name")} htmlFor="mw-flabel">
                <Input id="mw-flabel" value={firstLabel} onChange={(e) => setFirstLabel(e.target.value)} />
              </FormField>
            </div>
            <div className="media-row2">
              <FormField label={t("form.totalEpisodes")} htmlFor="mw-ftotal">
                <Input id="mw-ftotal" inputMode="numeric" value={firstTotal} onChange={(e) => setFirstTotal(e.target.value)} />
              </FormField>
              <FormField label={t("form.status")} htmlFor="mw-fstatus">
                <Select id="mw-fstatus" value={firstStatus} onChange={(e) => setFirstStatus(e.target.value as WatchStatus)} options={statusOptions()} />
              </FormField>
            </div>
          </fieldset>
        )}
        {categories.length > 0 && (
          <fieldset className="media-fieldset">
            <legend>{t("categories.title")}</legend>
            <div className="media-check-row">
              {categories.map((c) => (
                <Checkbox
                  key={c.id}
                  id={`mw-cat-${c.id}`}
                  label={c.name}
                  checked={cats.includes(c.id)}
                  onChange={(e) => setCats(e.target.checked ? [...cats, c.id] : cats.filter((x) => x !== c.id))}
                />
              ))}
            </div>
          </fieldset>
        )}
        <FormField label={t("form.tags")} htmlFor="mw-tags">
          <Input id="mw-tags" value={tags} onChange={(e) => setTags(e.target.value)} />
        </FormField>
        <FormField label={t("form.memo")} htmlFor="mw-memo">
          <Textarea id="mw-memo" rows={2} value={memo} onChange={(e) => setMemo(e.target.value)} />
        </FormField>
      </div>
    </Modal>
  );
}

// ── 추천 분류 관리 ───────────────────────────────────────────────────

export function CategoryModal({
  open,
  onClose,
  categories,
  onChanged,
}: {
  open: boolean;
  onClose: () => void;
  categories: MediaCategory[];
  onChanged: () => void;
}) {
  const [names, setNames] = useState<Record<string, string>>({});
  const [newName, setNewName] = useState("");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setNames(Object.fromEntries(categories.map((c) => [c.id, c.name])));
      setError(null);
      setNewName("");
    }
  }, [open, categories]);

  const run = async (fn: () => Promise<unknown>) => {
    setError(null);
    try {
      await fn();
      onChanged();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <Modal open={open} onClose={onClose} title={t("categories.title")} size="sm">
      <div className="media-form">
        <p className="media-hint">{t("categories.help")}</p>
        {error && <Alert variant="error">{error}</Alert>}
        {categories.map((c, i) => (
          <div key={c.id} className="media-cat-row">
            <span className="media-cat-dot" style={{ background: c.color ?? "var(--text-faint)" }} aria-hidden="true" />
            <Input
              aria-label={t("categories.nameLabel", { n: i + 1 })}
              value={names[c.id] ?? c.name}
              onChange={(e) => setNames({ ...names, [c.id]: e.target.value })}
            />
            <Button
              size="sm"
              disabled={(names[c.id] ?? c.name).trim() === c.name || (names[c.id] ?? "").trim() === ""}
              onClick={() => void run(() => mediaApi.updateCategory(c.id, { name: (names[c.id] ?? c.name).trim() }))}
            >
              {t("save")}
            </Button>
            <Button size="sm" variant="ghost" aria-label={t("deleteNamed", { name: c.name })} onClick={() => {
              if (window.confirm(t("categories.confirmDelete", { name: c.name }))) void run(() => mediaApi.deleteCategory(c.id));
            }}>
              ✕
            </Button>
          </div>
        ))}
        <div className="media-cat-row">
          <span className="media-cat-dot" aria-hidden="true" />
          <Input aria-label={t("categories.newLabel")} placeholder={t("categories.newPlaceholder")} value={newName} onChange={(e) => setNewName(e.target.value)} />
          <Button size="sm" variant="primary" disabled={newName.trim() === ""} onClick={() => void run(async () => {
            await mediaApi.createCategory({ name: newName.trim() });
            setNewName("");
          })}>
            {t("add")}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
