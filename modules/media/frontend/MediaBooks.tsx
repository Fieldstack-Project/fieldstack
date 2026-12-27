import { useCallback, useEffect, useState } from "react";

import { Alert, Button, Checkbox, FormField, Input, SearchInput, Select, Spinner, Textarea } from "@fieldstack/controls";

import {
  BOOK_TYPE_LABEL,
  OWNERSHIP_LABEL,
  bookCount,
  bookRole,
  mainTitle,
  mediaApi,
  type BookOwnership,
  type BookType,
  type MediaBook,
  type MediaWorkDetail,
} from "./api";
import { t } from "./i18n";
import { FormModal, parseCount } from "./MediaForms";

// ── 도서: 애니의 원작·관련 도서와 보유 권수 ────────────────────────────
// 작품 상세의 한 부분(BookSection)과, 애니 없는 도서까지 모두 보는 목록(#media/books).

interface WorkOption {
  id: string;
  title: string;
}

function BookRow({ book, workTitle, onEdit }: { book: MediaBook; workTitle?: string | null; onEdit: () => void }) {
  const split = [
    book.ownedPaper !== null ? t("book.paper", { n: book.ownedPaper }) : null,
    book.ownedEbook !== null ? t("book.ebook", { n: book.ownedEbook }) : null,
  ].filter(Boolean);
  return (
    <li className="media-row media-book">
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
      <span className="media-book-count">{bookCount(book)}</span>
      {split.length > 0 && <span className="media-row-sub">{split.join(" · ")}</span>}
      <button type="button" className="media-link-btn" onClick={onEdit}>
        {t("edit")}
      </button>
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
  const [error, setError] = useState<string | null>(null);
  const [edit, setEdit] = useState<MediaBook | "new" | null>(null);

  const load = useCallback(async () => {
    try {
      const [list, all] = await Promise.all([mediaApi.listBooks(query || undefined), mediaApi.listWorks()]);
      setBooks(list);
      setWorks(all.map((w) => ({ id: w.id, title: mainTitle(w) })));
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, [query]);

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
      <ul className="media-rows">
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
      await (book ? mediaApi.updateBook(book.id, body) : mediaApi.addBook(body));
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
    <FormModal open={open} title={book ? t("book.editTitle") : t("book.addTitle")} onClose={onClose} onSave={save} onDelete={book ? remove : undefined} error={error}>
      <FormField label={t("book.name")} htmlFor="mb-title">
        <Input id="mb-title" value={title} onChange={(e) => setTitle(e.target.value)} />
      </FormField>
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
