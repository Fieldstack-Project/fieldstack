import { useEffect, useState } from "react";

import { Alert, Button, Checkbox, FormField, Input, Modal, Select, Textarea } from "@fieldstack/controls";

import {
  ENTRY_TYPE_LABEL,
  STATUS_LABEL,
  mediaApi,
  type EntryType,
  type MediaCategory,
  type MediaWorkDetail,
  type WatchStatus,
  type WorkKind,
} from "./api";

// ── 포스터 (로그인 토큰이 필요해 받아서 blob 주소로) ────────────────────

export function PosterImg({ workId, version, title, className = "" }: { workId: string; version: string; title: string; className?: string }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    let made: string | null = null;
    mediaApi
      .posterUrl(workId)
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
  }, [workId, version]);
  if (!url) return <div className={`media-poster media-poster-empty ${className}`} aria-hidden="true">🎬</div>;
  return <img className={`media-poster ${className}`} src={url} alt={`${title} 포스터`} />;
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
    const t = setTimeout(onClose, 8000);
    return () => clearTimeout(t);
  }, [state, onClose]);
  if (!state) return null;
  return (
    <div className="media-undo-bar" role="status" aria-live="polite">
      <span className="media-undo-msg">{state.message}</span>
      {state.canUndo && (
        <button type="button" className="media-undo-btn" onClick={() => onUndo(state.entryId)}>
          되돌리기
        </button>
      )}
      <button type="button" className="media-undo-close" onClick={onClose} aria-label="닫기">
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

const STATUS_OPTIONS = (Object.keys(STATUS_LABEL) as WatchStatus[]).map((s) => ({ value: s, label: STATUS_LABEL[s] }));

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
  const [firstLabel, setFirstLabel] = useState("1기");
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
    setFirstLabel("1기");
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
      setFirstLabel("영화");
    } else {
      setFirstType("season");
      setFirstLabel("1기");
    }
  }, [kind, work]);

  const save = async () => {
    if (!titleKo.trim() && !titleJa.trim() && !titleEn.trim()) {
      setError("제목을 하나 이상 적어 주세요.");
      return;
    }
    const total = firstTotal.trim() === "" ? null : Number(firstTotal);
    if (total !== null && (!Number.isInteger(total) || total < 0)) {
      setError("전체 화수는 0 이상의 정수로 적어 주세요 (모르면 비워 두기).");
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
      title={work ? "작품 고치기" : "작품 추가"}
      size="md"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            취소
          </Button>
          <Button variant="primary" loading={saving} onClick={() => void save()}>
            저장
          </Button>
        </>
      }
    >
      <div className="media-form">
        {error && <Alert variant="error">{error}</Alert>}
        <div className="media-seg" role="radiogroup" aria-label="종류">
          {(["series", "movie"] as WorkKind[]).map((k) => (
            <button key={k} type="button" role="radio" aria-checked={kind === k} className={kind === k ? "on" : ""} onClick={() => setKind(k)}>
              {k === "series" ? "시리즈" : "영화"}
            </button>
          ))}
        </div>
        <FormField label="한국어 제목" htmlFor="mw-ko">
          <Input id="mw-ko" value={titleKo} onChange={(e) => setTitleKo(e.target.value)} />
        </FormField>
        <FormField label="일본어 제목" htmlFor="mw-ja">
          <Input id="mw-ja" value={titleJa} onChange={(e) => setTitleJa(e.target.value)} lang="ja" />
        </FormField>
        <FormField label="영어 제목" htmlFor="mw-en">
          <Input id="mw-en" value={titleEn} onChange={(e) => setTitleEn(e.target.value)} lang="en" />
        </FormField>
        <FormField label="별칭 (쉼표로 나눔)" htmlFor="mw-alias" helpText="줄임말·다른 표기. 어느 제목·별칭으로도 찾을 수 있습니다.">
          <Input id="mw-alias" value={aliases} onChange={(e) => setAliases(e.target.value)} />
        </FormField>
        {!work && (
          <fieldset className="media-fieldset">
            <legend>첫 항목</legend>
            <div className="media-row2">
              <FormField label="종류" htmlFor="mw-ftype">
                <Select
                  id="mw-ftype"
                  value={firstType}
                  onChange={(e) => setFirstType(e.target.value as EntryType)}
                  options={(Object.keys(ENTRY_TYPE_LABEL) as EntryType[]).map((t) => ({ value: t, label: ENTRY_TYPE_LABEL[t] }))}
                />
              </FormField>
              <FormField label="이름" htmlFor="mw-flabel">
                <Input id="mw-flabel" value={firstLabel} onChange={(e) => setFirstLabel(e.target.value)} />
              </FormField>
            </div>
            <div className="media-row2">
              <FormField label="전체 화수 (모르면 비움)" htmlFor="mw-ftotal">
                <Input id="mw-ftotal" inputMode="numeric" value={firstTotal} onChange={(e) => setFirstTotal(e.target.value)} />
              </FormField>
              <FormField label="상태" htmlFor="mw-fstatus">
                <Select id="mw-fstatus" value={firstStatus} onChange={(e) => setFirstStatus(e.target.value as WatchStatus)} options={STATUS_OPTIONS} />
              </FormField>
            </div>
          </fieldset>
        )}
        {categories.length > 0 && (
          <fieldset className="media-fieldset">
            <legend>추천 분류</legend>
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
        <FormField label="태그 (쉼표로 나눔)" htmlFor="mw-tags">
          <Input id="mw-tags" value={tags} onChange={(e) => setTags(e.target.value)} />
        </FormField>
        <FormField label="메모" htmlFor="mw-memo">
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
    <Modal open={open} onClose={onClose} title="추천 분류" size="sm">
      <div className="media-form">
        <p className="media-hint">이름을 바꾸면 모든 작품에 바로 반영됩니다. 지우면 작품에서 그 분류만 빠집니다.</p>
        {error && <Alert variant="error">{error}</Alert>}
        {categories.map((c, i) => (
          <div key={c.id} className="media-cat-row">
            <span className="media-cat-dot" style={{ background: c.color ?? "var(--text-faint)" }} aria-hidden="true" />
            <Input
              aria-label={`분류 ${i + 1} 이름`}
              value={names[c.id] ?? c.name}
              onChange={(e) => setNames({ ...names, [c.id]: e.target.value })}
            />
            <Button
              size="sm"
              disabled={(names[c.id] ?? c.name).trim() === c.name || (names[c.id] ?? "").trim() === ""}
              onClick={() => void run(() => mediaApi.updateCategory(c.id, { name: (names[c.id] ?? c.name).trim() }))}
            >
              저장
            </Button>
            <Button size="sm" variant="ghost" aria-label={`${c.name} 지우기`} onClick={() => {
              if (window.confirm(`"${c.name}" 분류를 지울까요? 작품에서 이 분류만 빠집니다.`)) void run(() => mediaApi.deleteCategory(c.id));
            }}>
              ✕
            </Button>
          </div>
        ))}
        <div className="media-cat-row">
          <span className="media-cat-dot" aria-hidden="true" />
          <Input aria-label="새 분류 이름" placeholder="새 분류" value={newName} onChange={(e) => setNewName(e.target.value)} />
          <Button size="sm" variant="primary" disabled={newName.trim() === ""} onClick={() => void run(async () => {
            await mediaApi.createCategory({ name: newName.trim() });
            setNewName("");
          })}>
            추가
          </Button>
        </div>
      </div>
    </Modal>
  );
}
