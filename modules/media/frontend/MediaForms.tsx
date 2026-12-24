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

// ── 공통: 저장·지우기 단추가 있는 창 ─────────────────────────────────

function FormModal({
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
  const run = async (fn: () => Promise<void>) => {
    setSaving(true);
    try {
      await fn();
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
              지우기
            </Button>
          )}
          <Button variant="ghost" onClick={onClose}>
            취소
          </Button>
          <Button variant="primary" loading={saving} onClick={() => void run(onSave)}>
            저장
          </Button>
        </>
      }
    >
      <div className="media-form">
        {error && <Alert variant="error">{error}</Alert>}
        {children}
      </div>
    </Modal>
  );
}

/** 빈 칸 = null(미상), 아니면 0 이상 정수 */
function parseCount(text: string): number | null | "bad" {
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
      setError("번호·화수는 0 이상의 정수로 적어 주세요 (모르면 비워 두기).");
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
    <FormModal open={open} title={entry ? `${entryName(entry)} 고치기` : "항목 추가"} onClose={onClose} onSave={save} onDelete={onDelete} error={error}>
      <div className="media-row2">
        <FormField label="종류" htmlFor="me-type">
          <Select
            id="me-type"
            value={entryType}
            onChange={(e) => setEntryType(e.target.value as EntryType)}
            options={(Object.keys(ENTRY_TYPE_LABEL) as EntryType[]).map((t) => ({ value: t, label: ENTRY_TYPE_LABEL[t] }))}
          />
        </FormField>
        <FormField label="번호 (몇 기·몇 번째)" htmlFor="me-seq">
          <Input id="me-seq" inputMode="numeric" value={seq} onChange={(e) => setSeq(e.target.value)} />
        </FormField>
      </div>
      <FormField label="이름" htmlFor="me-label" helpText="예: 2기, 1쿨, Final Season Part 2">
        <Input id="me-label" value={label} onChange={(e) => setLabel(e.target.value)} />
      </FormField>
      <FormField label="부제 (선택)" htmlFor="me-title" helpText="극장판·OVA 제목 — 검색에도 쓰입니다.">
        <Input id="me-title" value={title} onChange={(e) => setTitle(e.target.value)} />
      </FormField>
      <div className="media-row2">
        <FormField label="전체 화수 (모르면 비움)" htmlFor="me-total">
          <Input id="me-total" inputMode="numeric" value={total} onChange={(e) => setTotal(e.target.value)} />
        </FormField>
        {!entry && (
          <FormField label="상태" htmlFor="me-status">
            <Select
              id="me-status"
              value={status}
              onChange={(e) => setStatus(e.target.value as WatchStatus)}
              options={(Object.keys(STATUS_LABEL) as WatchStatus[]).map((s) => ({ value: s, label: STATUS_LABEL[s] }))}
            />
          </FormField>
        )}
      </div>
      <FormField label="메모" htmlFor="me-memo">
        <Textarea id="me-memo" rows={2} value={memo} onChange={(e) => setMemo(e.target.value)} />
      </FormField>
      {entry && onDelete && <p className="media-hint">지우면 이 항목의 회차 기록도 지워집니다. 이 항목에 붙은 후기·소장·링크는 작품 전체 것으로 남습니다.</p>}
    </FormModal>
  );
}

// ── 시청 회차 (재시청 기록 — 날짜·화수 고치기, 지난 기록 넣기) ───────────────

export function RunFormModal({
  open,
  run,
  onClose,
  onSave,
  onDelete,
}: {
  open: boolean;
  run: WatchRun | null;
  onClose: () => void;
  onSave: (body: Record<string, unknown>) => Promise<void>;
  onDelete?: () => Promise<void>;
}) {
  const [status, setStatus] = useState<RunStatus>("completed");
  const [startedOn, setStartedOn] = useState("");
  const [finishedOn, setFinishedOn] = useState("");
  const [lastEpisode, setLastEpisode] = useState("");
  const [memo, setMemo] = useState("");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setStatus(run?.status ?? "completed");
    setStartedOn(run?.startedOn ?? "");
    setFinishedOn(run?.finishedOn ?? "");
    setLastEpisode(run?.lastEpisode != null ? String(run.lastEpisode) : "");
    setMemo(run?.memo ?? "");
    setError(null);
  }, [open, run]);

  const save = async () => {
    const ep = parseCount(lastEpisode);
    if (ep === "bad") {
      setError("화수는 0 이상의 정수로 적어 주세요 (모르면 비워 두기).");
      return;
    }
    setError(null);
    try {
      await onSave({ status, startedOn: startedOn || null, finishedOn: finishedOn || null, lastEpisode: ep, memo });
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <FormModal open={open} title={run ? `${run.runNumber}회차 고치기` : "지난 시청 기록 넣기"} onClose={onClose} onSave={save} onDelete={onDelete} error={error}>
      <FormField label="상태" htmlFor="mr-status">
        <Select
          id="mr-status"
          value={status}
          onChange={(e) => setStatus(e.target.value as RunStatus)}
          options={(Object.keys(RUN_STATUS_LABEL) as RunStatus[]).map((s) => ({ value: s, label: RUN_STATUS_LABEL[s] }))}
        />
      </FormField>
      <div className="media-row2">
        <FormField label="시작한 날 (모르면 비움)" htmlFor="mr-start">
          <Input id="mr-start" type="date" value={startedOn} onChange={(e) => setStartedOn(e.target.value)} />
        </FormField>
        <FormField label="끝낸 날 (모르면 비움)" htmlFor="mr-end">
          <Input id="mr-end" type="date" value={finishedOn} onChange={(e) => setFinishedOn(e.target.value)} />
        </FormField>
      </div>
      <FormField label="마지막으로 본 화 (모르면 비움)" htmlFor="mr-ep">
        <Input id="mr-ep" inputMode="numeric" value={lastEpisode} onChange={(e) => setLastEpisode(e.target.value)} />
      </FormField>
      <FormField label="메모" htmlFor="mr-memo">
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
      setError("수량은 0 이상의 정수로 적어 주세요 (모르면 비워 두기).");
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
    <FormModal open={open} title={item ? "소장 고치기" : "소장 추가"} onClose={onClose} onSave={save} onDelete={onDelete} error={error}>
      <div className="media-row2">
        <FormField label="종류" htmlFor="mo-type">
          <Select
            id="mo-type"
            value={itemType}
            onChange={(e) => setItemType(e.target.value as OwnedType)}
            options={(Object.keys(OWNED_TYPE_LABEL) as OwnedType[]).map((t) => ({ value: t, label: OWNED_TYPE_LABEL[t] }))}
          />
        </FormField>
        <FormField label="항목" htmlFor="mo-entry">
          <Select
            id="mo-entry"
            value={entryId}
            onChange={(e) => setEntryId(e.target.value)}
            options={[{ value: NONE, label: "작품 전체" }, ...entries.map((e) => ({ value: e.id, label: entryName(e) }))]}
          />
        </FormField>
      </div>
      <FormField label="이름 (예: 원작 1~10권, 1기 전편 구매)" htmlFor="mo-label">
        <Input id="mo-label" value={label} onChange={(e) => setLabel(e.target.value)} />
      </FormField>
      <div className="media-row2">
        <FormField label="수량 (모르면 비움)" htmlFor="mo-qty">
          <Input id="mo-qty" inputMode="numeric" value={quantity} onChange={(e) => setQuantity(e.target.value)} />
        </FormField>
        <FormField label="구매처·플랫폼" htmlFor="mo-store">
          <Input id="mo-store" value={store} onChange={(e) => setStore(e.target.value)} />
        </FormField>
      </div>
      <Checkbox id="mo-owned" label="지금 가지고 있음" checked={owned} onChange={(e) => setOwned(e.target.checked)} />
      <FormField label="메모" htmlFor="mo-memo">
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
      setError("주소는 http:// 또는 https:// 로 시작해야 합니다.");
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
    <FormModal open={open} title={link ? "링크 고치기" : "링크 추가"} onClose={onClose} onSave={save} onDelete={onDelete} error={error}>
      <div className="media-row2">
        <FormField label="종류" htmlFor="ml-type">
          <Select
            id="ml-type"
            value={linkType}
            onChange={(e) => setLinkType(e.target.value as LinkType)}
            options={(Object.keys(LINK_TYPE_LABEL) as LinkType[]).map((t) => ({ value: t, label: LINK_TYPE_LABEL[t] }))}
          />
        </FormField>
        <FormField label="항목" htmlFor="ml-entry">
          <Select
            id="ml-entry"
            value={entryId}
            onChange={(e) => setEntryId(e.target.value)}
            options={[{ value: NONE, label: "작품 전체" }, ...entries.map((e) => ({ value: e.id, label: entryName(e) }))]}
          />
        </FormField>
      </div>
      <div className="media-row2">
        <FormField label="이름 (예: 넷플릭스)" htmlFor="ml-label">
          <Input id="ml-label" value={label} onChange={(e) => setLabel(e.target.value)} />
        </FormField>
        <FormField label="버전 (예: 무삭제판)" htmlFor="ml-version">
          <Input id="ml-version" value={version} onChange={(e) => setVersion(e.target.value)} />
        </FormField>
      </div>
      <FormField label="주소" htmlFor="ml-url">
        <Input id="ml-url" type="url" inputMode="url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://" />
      </FormField>
    </FormModal>
  );
}
