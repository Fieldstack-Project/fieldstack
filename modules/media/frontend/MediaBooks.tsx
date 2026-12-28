import { useCallback, useEffect, useRef, useState } from "react";

import { Alert, Button, Checkbox, FormField, Input, SearchInput, Select, Spinner, Textarea } from "@fieldstack/controls";

import {
  BOOK_TYPE_LABEL,
  OWNERSHIP_LABEL,
  bookCount,
  bookRole,
  checkImage,
  mainTitle,
  mediaApi,
  type BookOwnership,
  type BookType,
  type MediaBook,
  type MediaWorkDetail,
} from "./api";
import { t } from "./i18n";
import { FormModal, parseCount } from "./MediaForms";
import { BlobImg } from "./MediaParts";
import { BOOK_SORT_KEY, SortSelect, loadSort, saveSort } from "./MediaSort";

import { BOOK_SORTS, type BookSort } from "../types/index";

// ── 도서: 애니의 원작·관련 도서와 보유 권수 ────────────────────────────
// 작품 상세의 한 부분(BookSection)과, 애니 없는 도서까지 모두 보는 목록(#media/books).

interface WorkOption {
  id: string;
  title: string;
}

const NO_COVER = "📖";

/** 도서의 표지 — 없으면 책 그림이 있는 빈 자리 */
function BookCover({ book, className = "" }: { book: MediaBook; className?: string }) {
  return (
    <BlobImg
      load={book.coverVersion ? () => mediaApi.coverUrl(book.id) : null}
      version={`${book.id}:${book.coverVersion ?? ""}`}
      alt={t("book.coverAlt", { title: book.title })}
      empty={NO_COVER}
      className={`media-book-cover ${className}`}
    />
  );
}

/** 저장할 때 바꿀 표지: 새 파일 · null 빼기 · undefined 그대로 */
type CoverChange = File | null | undefined;

/** 도서 창의 표지 칸 — 고른 것은 "저장"을 눌러야 올라간다 */
function CoverField({ book, change, onChange }: { book: MediaBook | null; change: CoverChange; onChange: (c: CoverChange) => void }) {
  const fileRef = useRef<HTMLInputElement>(null);
  const [preview, setPreview] = useState<string | null>(null);
  useEffect(() => {
    if (!change) return setPreview(null);
    const url = URL.createObjectURL(change);
    setPreview(url);
    return () => URL.revokeObjectURL(url);
  }, [change]);
  const saved = Boolean(book?.coverVersion);
  const has = change === undefined ? saved : change !== null;
  return (
    <div className="media-cover-field" role="group" aria-label={t("book.cover")}>
      {preview ? (
        <img className="media-poster media-book-cover lg" src={preview} alt={t("book.coverNew")} />
      ) : book && change === undefined ? (
        <BookCover book={book} className="lg" />
      ) : (
        <div className="media-poster media-poster-empty media-book-cover lg" aria-hidden="true">{NO_COVER}</div>
      )}
      <input
        ref={fileRef}
        type="file"
        accept="image/png,image/jpeg,image/gif,image/webp"
        aria-label={t("book.cover")}
        hidden
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = "";
          if (f) onChange(f);
        }}
      />
      <div className="media-cover-side">
        <div className="media-cover-actions">
          <Button size="sm" onClick={() => fileRef.current?.click()}>{has ? t("book.coverChange") : t("book.coverAdd")}</Button>
          {has && (
            <Button size="sm" variant="ghost" onClick={() => onChange(saved ? null : undefined)}>{t("book.coverRemove")}</Button>
          )}
        </div>
        <span className="media-row-sub">{t("book.coverHint")}</span>
      </div>
    </div>
  );
}

function BookRow({ book, workTitle, onEdit }: { book: MediaBook; workTitle?: string | null; onEdit: () => void }) {
  const split = [
    book.ownedPaper !== null ? t("book.paper", { n: book.ownedPaper }) : null,
    book.ownedEbook !== null ? t("book.ebook", { n: book.ownedEbook }) : null,
  ].filter(Boolean);
  return (
    <li className="media-row media-book">
      <BookCover book={book} />
      <div className="media-book-body">
        <span className="media-book-name">{book.title}</span>
        <span className="media-row-sub">
          {bookRole(book)}
          {workTitle !== undefined && (
            <>
              {" · "}
              {book.workId ? <a href={`#media/${book.workId}`}>{workTitle ?? t("untitled")}</a> : t("book.standalone")}
            </>
          )}
        </span>
        {book.memo && <p className="media-book-memo">{book.memo}</p>}
      </div>
      <div className="media-book-side">
        <span className="media-book-count">{bookCount(book)}</span>
        {split.length > 0 && <span className="media-row-sub">{split.join(" · ")}</span>}
        <button type="button" className="media-link-btn" onClick={onEdit}>
          {t("edit")}
        </button>
      </div>
    </li>
  );
}

/** 작품 상세 안: 이 애니의 원작·관련 도서 */
export function BookSection({ work, title, onChanged }: { work: MediaWorkDetail; title: string; onChanged: () => Promise<void> }) {
  const [edit, setEdit] = useState<MediaBook | "new" | null>(null);
  return (
    <section className="media-section" aria-labelledby="media-sec-books">
      <div className="media-section-head">
        <h3 id="media-sec-books" className="media-section-title">{t("book.section")}</h3>
        <Button size="sm" onClick={() => setEdit("new")}>{t("book.add")}</Button>
      </div>
      {work.books.length === 0 ? (
        <p className="media-hint">{t("book.hint")}</p>
      ) : (
        <ul className="media-rows">
          {work.books.map((b) => (
            <BookRow key={b.id} book={b} onEdit={() => setEdit(b)} />
          ))}
        </ul>
      )}
      <BookFormModal
        open={edit !== null}
        book={edit === "new" ? null : edit}
        defaults={{ workId: work.id, title }}
        onClose={() => setEdit(null)}
        onDone={async () => {
          setEdit(null);
          await onChanged();
        }}
      />
    </section>
  );
}

/** 도서 전체 목록 (#media/books) */
export function MediaBooks() {
  const [books, setBooks] = useState<MediaBook[] | null>(null);
  const [works, setWorks] = useState<WorkOption[]>([]);
  const [q, setQ] = useState("");
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<BookSort>(() => loadSort(BOOK_SORT_KEY, BOOK_SORTS));
  const [error, setError] = useState<string | null>(null);
  const [edit, setEdit] = useState<MediaBook | "new" | null>(null);

  const load = useCallback(async () => {
    try {
      const [list, all] = await Promise.all([mediaApi.listBooks(sort, query || undefined), mediaApi.listWorks()]);
      setBooks(list);
      setWorks(all.map((w) => ({ id: w.id, title: mainTitle(w) })));
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, [query, sort]);

  useEffect(() => {
    void load();
  }, [load]);

  const titleOf = (id: string | null) => works.find((w) => w.id === id)?.title ?? null;

  return (
    <div className="media-page">
      <button type="button" className="media-back" onClick={() => (window.location.hash = "#media")}>
        {t("detail.back")}
      </button>
      <div className="media-header">
        <h2>{t("book.title")}</h2>
        <Button variant="primary" onClick={() => setEdit("new")}>
          {t("book.add")}
        </Button>
      </div>
      <p className="media-hint">{t("book.listHint")}</p>
      <SearchInput
        className="media-search"
        placeholder={t("book.search")}
        aria-label={t("book.search")}
        value={q}
        onChange={(e) => setQ(e.target.value)}
        onSearch={setQuery}
        onClear={() => setQ("")}
      />
      <div className="media-filters">
        <SortSelect
          value={sort}
          sorts={BOOK_SORTS}
          onChange={(s) => {
            setSort(s);
            saveSort(BOOK_SORT_KEY, s);
          }}
        />
      </div>
      {error && (
        <Alert variant="error" onClose={() => setError(null)}>
          {error}
        </Alert>
      )}
      {books === null && !error && (
        <div className="media-loading">
          <Spinner />
        </div>
      )}
      {books?.length === 0 && <p className="media-hint">{query ? t("book.noMatch") : t("book.empty")}</p>}
      <ul className="media-rows media-book-list">
        {books?.map((b) => (
          <BookRow key={b.id} book={b} workTitle={titleOf(b.workId)} onEdit={() => setEdit(b)} />
        ))}
      </ul>
      <BookFormModal
        open={edit !== null}
        book={edit === "new" ? null : edit}
        works={works}
        onClose={() => setEdit(null)}
        onDone={async () => {
          setEdit(null);
          await load();
        }}
      />
    </div>
  );
}

function BookFormModal({
  open,
  book,
  defaults,
  works,
  onClose,
  onDone,
}: {
  open: boolean;
  book: MediaBook | null;
  /** 새 도서의 처음 값 (작품 상세에서 넣을 때) */
  defaults?: { workId: string; title: string };
  /** 붙일 작품을 고를 수 있게 (도서 목록에서만) */
  works?: WorkOption[];
  onClose: () => void;
  onDone: () => Promise<void>;
}) {
  const [title, setTitle] = useState("");
  const [workId, setWorkId] = useState("");
  const [bookType, setBookType] = useState<BookType | "">("");
  const [isOriginal, setIsOriginal] = useState(true);
  const [total, setTotal] = useState("");
  const [ownership, setOwnership] = useState<BookOwnership>("owned");
  const [owned, setOwned] = useState("");
  const [paper, setPaper] = useState("");
  const [ebook, setEbook] = useState("");
  const [memo, setMemo] = useState("");
  const [cover, setCover] = useState<CoverChange>(undefined);
  /** 도서는 저장됐는데 표지만 못 바꿨을 때 — 다시 눌러도 도서를 또 만들지 않고, 닫으면 목록을 새로 읽게 */
  const [stored, setStored] = useState<MediaBook | null>(null);
  const [error, setError] = useState<string | null>(null);
  const defaultTitle = defaults?.title ?? "";
  const defaultWork = defaults?.workId ?? "";

  useEffect(() => {
    if (!open) return;
    const n = (v: number | null | undefined) => (v == null ? "" : String(v));
    const has = book?.ownership === "owned";
    setTitle(book?.title ?? defaultTitle);
    setWorkId(book ? (book.workId ?? "") : defaultWork);
    setBookType(book?.bookType ?? "");
    setIsOriginal(book?.isOriginal ?? true);
    setTotal(n(book?.totalVolumes));
    setOwnership(book?.ownership ?? "owned");
    setOwned(has ? n(book?.ownedVolumes) : "");
    setPaper(has ? n(book?.ownedPaper) : "");
    setEbook(has ? n(book?.ownedEbook) : "");
    setMemo(book?.memo ?? "");
    setCover(undefined);
    setStored(null);
    setError(null);
  }, [open, book, defaultTitle, defaultWork]);

  const save = async () => {
    if (!title.trim()) return setError(t("book.needTitle"));
    const have = ownership === "owned";
    const [totalVolumes, ownedVolumes, ownedPaper, ownedEbook] = [total, have ? owned : "", have ? paper : "", have ? ebook : ""].map(parseCount);
    if ([totalVolumes, ownedVolumes, ownedPaper, ownedEbook].includes("bad")) return setError(t("book.countInvalid"));
    setError(null);
    const body = {
      title,
      bookType: bookType || null,
      isOriginal,
      totalVolumes,
      ownership,
      ownedVolumes,
      ownedPaper,
      ownedEbook,
      memo,
      // 연결을 바꿀 수 있는 곳에서만 보낸다
      ...(works || !book ? { workId: workId || null } : {}),
    };
    try {
      if (cover) checkImage(cover);
      const current = book ?? stored;
      const saved = await (current ? mediaApi.updateBook(current.id, body) : mediaApi.addBook(body));
      setStored(saved);
      if (cover) await mediaApi.uploadCover(saved.id, cover);
      else if (cover === null) await mediaApi.deleteCover(saved.id);
      await onDone();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const remove = async () => {
    if (!book || !window.confirm(t("book.confirmDelete", { title: book.title }))) return;
    try {
      await mediaApi.deleteBook(book.id);
      await onDone();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <FormModal open={open} title={book ? t("book.editTitle") : t("book.addTitle")} onClose={stored ? () => void onDone() : onClose} onSave={save} onDelete={book ? remove : undefined} error={error}>
      <FormField label={t("book.name")} htmlFor="mb-title">
        <Input id="mb-title" value={title} onChange={(e) => setTitle(e.target.value)} />
      </FormField>
      <CoverField book={book} change={cover} onChange={setCover} />
      {works && (
        <FormField label={t("book.work")} htmlFor="mb-work">
          <Select id="mb-work" value={workId} onChange={(e) => setWorkId(e.target.value)} options={[{ value: "", label: t("book.noWork") }, ...works.map((w) => ({ value: w.id, label: w.title }))]} />
        </FormField>
      )}
      <div className="media-row2">
        <FormField label={t("book.type")} htmlFor="mb-type">
          <Select
            id="mb-type"
            value={bookType}
            onChange={(e) => setBookType(e.target.value as BookType | "")}
            options={[{ value: "", label: t("book.typeUnknown") }, ...(Object.keys(BOOK_TYPE_LABEL) as BookType[]).map((k) => ({ value: k, label: BOOK_TYPE_LABEL[k] }))]}
          />
        </FormField>
        <FormField label={t("book.total")} htmlFor="mb-total">
          <Input id="mb-total" inputMode="numeric" value={total} onChange={(e) => setTotal(e.target.value)} />
        </FormField>
      </div>
      <Checkbox id="mb-original" label={t("book.isOriginal")} checked={isOriginal} onChange={(e) => setIsOriginal(e.target.checked)} />
      <div className="media-row2">
        <FormField label={t("book.ownership")} htmlFor="mb-own">
          <Select
            id="mb-own"
            value={ownership}
            onChange={(e) => setOwnership(e.target.value as BookOwnership)}
            options={(Object.keys(OWNERSHIP_LABEL) as BookOwnership[]).map((k) => ({ value: k, label: OWNERSHIP_LABEL[k] }))}
          />
        </FormField>
        {ownership === "owned" && (
          <FormField label={t("book.ownedVolumes")} htmlFor="mb-owned">
            <Input id="mb-owned" inputMode="numeric" value={owned} onChange={(e) => setOwned(e.target.value)} />
          </FormField>
        )}
      </div>
      {ownership === "owned" && (
        <div className="media-row2">
          <FormField label={t("book.ownedPaper")} htmlFor="mb-paper">
            <Input id="mb-paper" inputMode="numeric" value={paper} onChange={(e) => setPaper(e.target.value)} />
          </FormField>
          <FormField label={t("book.ownedEbook")} htmlFor="mb-ebook">
            <Input id="mb-ebook" inputMode="numeric" value={ebook} onChange={(e) => setEbook(e.target.value)} />
          </FormField>
        </div>
      )}
      <FormField label={t("form.memo")} htmlFor="mb-memo">
        <Textarea id="mb-memo" rows={2} value={memo} onChange={(e) => setMemo(e.target.value)} />
      </FormField>
    </FormModal>
  );
}
