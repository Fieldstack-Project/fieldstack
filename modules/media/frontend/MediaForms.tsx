import { useEffect, useState, type ReactNode } from "react";

import { Alert, Button, Checkbox, FormField, Input, Modal, Select, Textarea } from "@fieldstack/controls";

import {
  ENTRY_TYPE_LABEL,
  LINK_TYPE_LABEL,
  OWNED_TYPE_LABEL,
  RUN_STATUS_LABEL,
  STATUS_LABEL,
  entryName,
  type EntryType,
  type LinkType,
  type MediaEntry,
  type MediaLink,
  type OwnedItem,
  type OwnedType,
  type RunStatus,
  type WatchRun,
  type WatchStatus,
} from "./api";
import { t } from "./i18n";

// ── 공통: 저장·지우기 단추가 있는 창 ─────────────────────────────────

export function FormModal({
  open,
  title,
  onClose,
  onSave,
  onDelete,
  error,
  children,
}: {
  open: boolean;
  title: string;
  onClose: () => void;
  onSave: () => Promise<void>;
  onDelete?: () => Promise<void>;
  error: string | null;
  children: ReactNode;
}) {
  const [saving, setSaving] = useState(false);
  /** 지우기가 실패한 까닭 (저장이 실패한 까닭은 부르는 쪽이 error 로 준다) */
  const [failed, setFailed] = useState<string | null>(null);
  useEffect(() => setFailed(null), [open]);
  const run = async (fn: () => Promise<void>) => {
    setSaving(true);
    setFailed(null);
    try {
      await fn();
    } catch (e) {
      setFailed((e as Error).message);
    } finally {
      setSaving(false);
    }
  };
  return (
    <Modal
      open={open}
      onClose={onClose}
      title={title}
      size="sm"
      footer={
        <>
          {onDelete && (
            <Button variant="danger" className="media-modal-delete" disabled={saving} onClick={() => void run(onDelete)}>
              {t("delete")}
            </Button>
          )}
          <Button variant="ghost" onClick={onClose}>
            {t("cancel")}
          </Button>
          <Button variant="primary" loading={saving} onClick={() => void run(onSave)}>
            {t("save")}
          </Button>
        </>
      }
    >
      <div className="media-form">
        {(failed ?? error) && <Alert variant="error">{failed ?? error}</Alert>}
        {children}
      </div>
    </Modal>
  );
}

/** 빈 칸 = null(미상), 아니면 0 이상 정수 */
export function parseCount(text: string): number | null | "bad" {
  const t = text.trim();
  if (t === "") return null;
  const n = Number(t);
  return Number.isInteger(n) && n >= 0 ? n : "bad";
}

// ── 항목 (시즌·파트·OVA·OAD·극장판) ─────────────────────────────────

export function EntryFormModal({
  open,
  entry,
  onClose,
  onSave,
  onDelete,
}: {
  open: boolean;
  entry: MediaEntry | null;
  onClose: () => void;
  onSave: (body: Record<string, unknown>) => Promise<void>;
  onDelete?: () => Promise<void>;
}) {
  const [entryType, setEntryType] = useState<EntryType>("season");
  const [seq, setSeq] = useState("");
  const [label, setLabel] = useState("");
  const [title, setTitle] = useState("");
  const [total, setTotal] = useState("");
  const [status, setStatus] = useState<WatchStatus>("planned");
  const [memo, setMemo] = useState("");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setEntryType(entry?.entryType ?? "season");
    setSeq(entry?.seqNumber != null ? String(entry.seqNumber) : "");
    setLabel(entry?.label ?? "");
    setTitle(entry?.title ?? "");
    setTotal(entry?.totalEpisodes != null ? String(entry.totalEpisodes) : "");
    setStatus("planned");
    setMemo(entry?.memo ?? "");
    setError(null);
  }, [open, entry]);

  const save = async () => {
    const seqNumber = parseCount(seq);
    const totalEpisodes = parseCount(total);
    if (seqNumber === "bad" || totalEpisodes === "bad") {
      setError(t("form.seqInvalid"));
      return;
    }
    setError(null);
    try {
      await onSave({ entryType, seqNumber, label, title, totalEpisodes, memo, ...(entry ? {} : { status }) });
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <FormModal open={open} title={entry ? t("form.editNamed", { name: entryName(entry) }) : t("form.addEntry")} onClose={onClose} onSave={save} onDelete={onDelete} error={error}>
      <div className="media-row2">
        <FormField label={t("form.kind")} htmlFor="me-type">
          <Select
            id="me-type"
            value={entryType}
            onChange={(e) => setEntryType(e.target.value as EntryType)}
            options={(Object.keys(ENTRY_TYPE_LABEL) as EntryType[]).map((type) => ({ value: type, label: ENTRY_TYPE_LABEL[type] }))}
          />
        </FormField>
        <FormField label={t("form.seq")} htmlFor="me-seq">
          <Input id="me-seq" inputMode="numeric" value={seq} onChange={(e) => setSeq(e.target.value)} />
        </FormField>
      </div>
      <FormField label={t("form.name")} htmlFor="me-label" helpText={t("form.entryNameHelp")}>
        <Input id="me-label" value={label} onChange={(e) => setLabel(e.target.value)} />
      </FormField>
      <FormField label={t("form.subtitle")} htmlFor="me-title" helpText={t("form.subtitleHelp")}>
        <Input id="me-title" value={title} onChange={(e) => setTitle(e.target.value)} />
      </FormField>
      <div className="media-row2">
        <FormField label={t("form.totalEpisodes")} htmlFor="me-total">
          <Input id="me-total" inputMode="numeric" value={total} onChange={(e) => setTotal(e.target.value)} />
        </FormField>
        {!entry && (
          <FormField label={t("form.status")} htmlFor="me-status">
            <Select
              id="me-status"
              value={status}
              onChange={(e) => setStatus(e.target.value as WatchStatus)}
              options={(Object.keys(STATUS_LABEL) as WatchStatus[]).map((s) => ({ value: s, label: STATUS_LABEL[s] }))}
            />
          </FormField>
        )}
      </div>
      <FormField label={t("form.memo")} htmlFor="me-memo">
        <Textarea id="me-memo" rows={2} value={memo} onChange={(e) => setMemo(e.target.value)} />
      </FormField>
      {entry && onDelete && <p className="media-hint">{t("form.entryDeleteHint")}</p>}
    </FormModal>
  );
}

// ── 시청 회차 (재시청 기록 — 날짜·화수 고치기, 지난 기록 넣기) ───────────────

/** 시작 화수만 정하는 작은 창 — 아직 한 화도 기록하지 않은 회차에 (기록이 있으면 회차 고치기에서) */
export function StartFormModal({
  open,
  start,
  onClose,
  onSave,
}: {
  open: boolean;
  start: number | null;
  onClose: () => void;
  onSave: (startEpisode: number | null) => Promise<void>;
}) {
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setText(start !== null ? String(start) : "");
    setError(null);
  }, [open, start]);

  const save = async () => {
    const n = parseCount(text);
    if (n === "bad") {
      setError(t("form.startInvalid"));
      return;
    }
    setError(null);
    try {
      await onSave(n);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <FormModal open={open} title={t("form.startTitle")} onClose={onClose} onSave={save} error={error}>
      <FormField label={t("form.startEpisode")} htmlFor="ms-start" helpText={t("form.startHelp")}>
        <Input id="ms-start" inputMode="numeric" autoFocus value={text} onChange={(e) => setText(e.target.value)} />
      </FormField>
    </FormModal>
  );
}

export function RunFormModal({
  open,
  run,
  movie,
  onClose,
  onSave,
  onDelete,
}: {
  open: boolean;
  run: WatchRun | null;
  /** 봤음/안 봄으로 보이는 극장판 — 시작 화수 칸이 없음 */
  movie: boolean;
  onClose: () => void;
  onSave: (body: Record<string, unknown>) => Promise<void>;
  onDelete?: () => Promise<void>;
}) {
  const [status, setStatus] = useState<RunStatus>("completed");
  const [startedOn, setStartedOn] = useState("");
  const [finishedOn, setFinishedOn] = useState("");
  const [startEpisode, setStartEpisode] = useState("");
  const [lastEpisode, setLastEpisode] = useState("");
  const [memo, setMemo] = useState("");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setStatus(run?.status ?? "completed");
    setStartedOn(run?.startedOn ?? "");
    setFinishedOn(run?.finishedOn ?? "");
    setStartEpisode(run?.startEpisode != null ? String(run.startEpisode) : "");
    setLastEpisode(run?.lastEpisode != null ? String(run.lastEpisode) : "");
    setMemo(run?.memo ?? "");
    setError(null);
  }, [open, run]);

  const save = async () => {
    const ep = parseCount(lastEpisode);
    const start = movie ? null : parseCount(startEpisode);
    if (ep === "bad" || start === "bad") {
      setError(t(ep === "bad" ? "form.episodeInvalid" : "form.startInvalid"));
      return;
    }
    setError(null);
    try {
      await onSave({ status, startedOn: startedOn || null, finishedOn: finishedOn || null, startEpisode: start, lastEpisode: ep, memo });
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <FormModal open={open} title={run ? t("form.editRun", { n: run.runNumber }) : t("form.addPastRun")} onClose={onClose} onSave={save} onDelete={onDelete} error={error}>
      <FormField label={t("form.status")} htmlFor="mr-status">
        <Select
          id="mr-status"
          value={status}
          onChange={(e) => setStatus(e.target.value as RunStatus)}
          options={(Object.keys(RUN_STATUS_LABEL) as RunStatus[]).map((s) => ({ value: s, label: RUN_STATUS_LABEL[s] }))}
        />
      </FormField>
      <div className="media-row2">
        <FormField label={t("form.startedOn")} htmlFor="mr-start">
          <Input id="mr-start" type="date" value={startedOn} onChange={(e) => setStartedOn(e.target.value)} />
        </FormField>
        <FormField label={t("form.finishedOn")} htmlFor="mr-end">
          <Input id="mr-end" type="date" value={finishedOn} onChange={(e) => setFinishedOn(e.target.value)} />
        </FormField>
      </div>
      <div className={movie ? undefined : "media-row2"}>
        {!movie && (
          <FormField label={t("form.startEpisode")} htmlFor="mr-from">
            <Input id="mr-from" inputMode="numeric" value={startEpisode} onChange={(e) => setStartEpisode(e.target.value)} />
          </FormField>
        )}
        <FormField label={t("form.lastEpisode")} htmlFor="mr-ep">
          <Input id="mr-ep" inputMode="numeric" value={lastEpisode} onChange={(e) => setLastEpisode(e.target.value)} />
        </FormField>
      </div>
      <FormField label={t("form.memo")} htmlFor="mr-memo">
        <Textarea id="mr-memo" rows={2} value={memo} onChange={(e) => setMemo(e.target.value)} />
      </FormField>
    </FormModal>
  );
}

// ── 소장 ────────────────────────────────────────────────────────────

const NONE = "";

export function OwnedFormModal({
  open,
  item,
  entries,
  onClose,
  onSave,
  onDelete,
}: {
  open: boolean;
  item: OwnedItem | null;
  entries: MediaEntry[];
  onClose: () => void;
  onSave: (body: Record<string, unknown>) => Promise<void>;
  onDelete?: () => Promise<void>;
}) {
  const [itemType, setItemType] = useState<OwnedType>("paper_book");
  const [entryId, setEntryId] = useState(NONE);
  const [label, setLabel] = useState("");
  const [quantity, setQuantity] = useState("");
  const [owned, setOwned] = useState(true);
  const [store, setStore] = useState("");
  const [memo, setMemo] = useState("");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setItemType(item?.itemType ?? "paper_book");
    setEntryId(item?.entryId ?? NONE);
    setLabel(item?.label ?? "");
    setQuantity(item?.quantity != null ? String(item.quantity) : "");
    setOwned(item?.owned ?? true);
    setStore(item?.store ?? "");
    setMemo(item?.memo ?? "");
    setError(null);
  }, [open, item]);

  const save = async () => {
    const q = parseCount(quantity);
    if (q === "bad") {
      setError(t("form.quantityInvalid"));
      return;
    }
    setError(null);
    try {
      await onSave({ itemType, entryId: entryId || null, label, quantity: q, owned, store, memo });
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <FormModal open={open} title={item ? t("form.editOwned") : t("form.addOwned")} onClose={onClose} onSave={save} onDelete={onDelete} error={error}>
      <div className="media-row2">
        <FormField label={t("form.kind")} htmlFor="mo-type">
          <Select
            id="mo-type"
            value={itemType}
            onChange={(e) => setItemType(e.target.value as OwnedType)}
            options={(Object.keys(OWNED_TYPE_LABEL) as OwnedType[]).map((type) => ({ value: type, label: OWNED_TYPE_LABEL[type] }))}
          />
        </FormField>
        <FormField label={t("form.entry")} htmlFor="mo-entry">
          <Select
            id="mo-entry"
            value={entryId}
            onChange={(e) => setEntryId(e.target.value)}
            options={[{ value: NONE, label: t("wholeWork") }, ...entries.map((e) => ({ value: e.id, label: entryName(e) }))]}
          />
        </FormField>
      </div>
      <FormField label={t("form.ownedName")} htmlFor="mo-label">
        <Input id="mo-label" value={label} onChange={(e) => setLabel(e.target.value)} />
      </FormField>
      <div className="media-row2">
        <FormField label={t("form.quantity")} htmlFor="mo-qty">
          <Input id="mo-qty" inputMode="numeric" value={quantity} onChange={(e) => setQuantity(e.target.value)} />
        </FormField>
        <FormField label={t("form.store")} htmlFor="mo-store">
          <Input id="mo-store" value={store} onChange={(e) => setStore(e.target.value)} />
        </FormField>
      </div>
      <Checkbox id="mo-owned" label={t("form.ownedNow")} checked={owned} onChange={(e) => setOwned(e.target.checked)} />
      <FormField label={t("form.memo")} htmlFor="mo-memo">
        <Textarea id="mo-memo" rows={2} value={memo} onChange={(e) => setMemo(e.target.value)} />
      </FormField>
    </FormModal>
  );
}

// ── 링크 ────────────────────────────────────────────────────────────

export function LinkFormModal({
  open,
  link,
  entries,
  onClose,
  onSave,
  onDelete,
}: {
  open: boolean;
  link: MediaLink | null;
  entries: MediaEntry[];
  onClose: () => void;
  onSave: (body: Record<string, unknown>) => Promise<void>;
  onDelete?: () => Promise<void>;
}) {
  const [linkType, setLinkType] = useState<LinkType>("ott");
  const [entryId, setEntryId] = useState(NONE);
  const [label, setLabel] = useState("");
  const [version, setVersion] = useState("");
  const [url, setUrl] = useState("");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setLinkType(link?.linkType ?? "ott");
    setEntryId(link?.entryId ?? NONE);
    setLabel(link?.label ?? "");
    setVersion(link?.version ?? "");
    setUrl(link?.url ?? "");
    setError(null);
  }, [open, link]);

  const save = async () => {
    if (!/^https?:\/\//i.test(url.trim())) {
      setError(t("form.urlInvalid"));
      return;
    }
    setError(null);
    try {
      await onSave({ linkType, entryId: entryId || null, label, version, url: url.trim() });
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <FormModal open={open} title={link ? t("form.editLink") : t("form.addLink")} onClose={onClose} onSave={save} onDelete={onDelete} error={error}>
      <div className="media-row2">
        <FormField label={t("form.kind")} htmlFor="ml-type">
          <Select
            id="ml-type"
            value={linkType}
            onChange={(e) => setLinkType(e.target.value as LinkType)}
            options={(Object.keys(LINK_TYPE_LABEL) as LinkType[]).map((type) => ({ value: type, label: LINK_TYPE_LABEL[type] }))}
          />
        </FormField>
        <FormField label={t("form.entry")} htmlFor="ml-entry">
          <Select
            id="ml-entry"
            value={entryId}
            onChange={(e) => setEntryId(e.target.value)}
            options={[{ value: NONE, label: t("wholeWork") }, ...entries.map((e) => ({ value: e.id, label: entryName(e) }))]}
          />
        </FormField>
      </div>
      <div className="media-row2">
        <FormField label={t("form.linkName")} htmlFor="ml-label">
          <Input id="ml-label" value={label} onChange={(e) => setLabel(e.target.value)} />
        </FormField>
        <FormField label={t("form.linkVersion")} htmlFor="ml-version">
          <Input id="ml-version" value={version} onChange={(e) => setVersion(e.target.value)} />
        </FormField>
      </div>
      <FormField label={t("form.url")} htmlFor="ml-url">
        <Input id="ml-url" type="url" inputMode="url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://" />
      </FormField>
    </FormModal>
  );
}
