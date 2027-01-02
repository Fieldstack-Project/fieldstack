import { useCallback, useEffect, useRef, useState } from "react";

import { Alert, Button, Checkbox, FormField, Icon, Input, SearchInput, Select, Spinner, Textarea } from "@fieldstack/controls";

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
import { infoApi } from "./infoApi";
import { BlobImg } from "./MediaParts";
import { BOOK_SORT_KEY, SortSelect, loadSort, saveSort } from "./MediaSort";

import { BOOK_SORTS, type BookOriginCandidate, type BookSort } from "../types/index";

// ── 도서: 애니의 원작·관련 도서와 보유 권수 ────────────────────────────
// 작품 상세의 한 부분(BookSection)과, 애니 없는 도서까지 모두 보는 목록(#media/books).

interface WorkOption {
  id: string;
  title: string;
}

const NO_COVER = "book-open";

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
        <div className="media-poster media-poster-empty media-book-cover lg" aria-hidden="true"><Icon name={NO_COVER} size="xl" /></div>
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

/** '글 ○○ · 그림 △△' (한 사람이면 '작가 ○○') */
function creditLine({ author, artist }: Pick<MediaBook, "author" | "artist">): string {
  if (author && (!artist || artist === author)) return t("book.creditOne", { name: author });
  return [author && t("book.creditAuthor", { name: author }), artist && t("book.creditArtist", { name: artist })].filter(Boolean).join(" · ");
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
        {book.originalTitle && <span className="media-row-sub">{book.originalTitle}</span>}
        {(book.author || book.artist) && <span className="media-row-sub">{creditLine(book)}</span>}
        {book.originId && (
          <a className="media-row-sub media-book-origin" href={`https://www.wikidata.org/wiki/${book.originId}`} target="_blank" rel="noopener noreferrer">
            Wikidata <Icon name="external-link" size="sm" />
          </a>
        )}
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
        <Button size="sm" onClick={() => setEdit("new")} aria-label={t("book.addTitle")}><Icon name="plus" /> {t("book.add")}</Button>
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

  // 늦게 온 앞 검색의 답은 버린다
  const turn = useRef(0);

  const load = useCallback(async () => {
    const mine = ++turn.current;
    try {
      const [list, all] = await Promise.all([mediaApi.listBooks(sort, query || undefined), mediaApi.listWorks()]);
      if (mine !== turn.current) return;
      setBooks(list);
      setWorks(all.map((w) => ({ id: w.id, title: mainTitle(w) })));
      setError(null);
    } catch (e) {
      if (mine === turn.current) setError((e as Error).message);
    }
  }, [query, sort]);

  useEffect(() => {
    void load();
  }, [load]);

  const titleOf = (id: string | null) => works.find((w) => w.id === id)?.title ?? null;

  return (
    <div className="media-page">
      <button type="button" className="media-back" onClick={() => (window.location.hash = "#media")}>
        <Icon name="chevron-left" /> {t("detail.back")}
      </button>
      <div className="media-header">
        <h2>{t("book.title")}</h2>
        <Button variant="primary" onClick={() => setEdit("new")} aria-label={t("book.addTitle")}>
          <Icon name="plus" /> {t("book.add")}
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

/** 붙은 애니의 "원작"을 Wikidata 에서 찾아 고르기 — 고르면 빈 칸만 채우고, 저장은 사용자가 */
function OriginFinder({ workId, title, onFill, onTitle }: { workId: string; title: string; onFill: (c: BookOriginCandidate) => void; onTitle: (title: string) => void }) {
  const [list, setList] = useState<BookOriginCandidate[] | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!workId) return null;

  const find = async () => {
    setBusy(true);
    setError(null);
    try {
      setList(await infoApi.origins(workId));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="media-origin">
      <div className="media-origin-head">
        <Button size="sm" loading={busy} onClick={() => void find()}>{t("book.originFind")}</Button>
        <span className="media-row-sub">{t("book.originHint")}</span>
      </div>
      {error && <Alert variant="warning">{error}</Alert>}
      {list?.length === 0 && <p className="media-hint">{t("book.originNone")}</p>}
      {list && list.length > 0 && (
        <ul className="media-rows">
          {list.map((c) => {
            const name = c.titleKo ?? c.originalTitle ?? c.originId;
            const credit = creditLine({ author: c.authors.join(", ") || null, artist: c.artists.join(", ") || null });
            return (
              <li key={c.originId} className="media-row">
                <span className="media-row-main">
                  {name}
                  <span className="media-origin-sub">
                    {[c.originalTitle !== name ? c.originalTitle : null, c.bookType && BOOK_TYPE_LABEL[c.bookType], c.year, credit].filter(Boolean).join(" · ")}
                  </span>
                </span>
                {picked === c.originId && c.titleKo && c.titleKo !== title.trim() && (
                  <button type="button" className="media-link-btn" onClick={() => onTitle(c.titleKo!)}>{t("book.originUseTitle")}</button>
                )}
                <Button
                  size="sm"
                  aria-label={t("book.originFillNamed", { title: name })}
                  disabled={picked === c.originId}
                  onClick={() => {
                    setPicked(c.originId);
                    onFill(c);
                  }}
                >
                  {picked === c.originId ? t("book.originFilled") : t("book.originFill")}
                </Button>
              </li>
            );
          })}
        </ul>
      )}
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
  const [originalTitle, setOriginalTitle] = useState("");
  const [author, setAuthor] = useState("");
  const [artist, setArtist] = useState("");
  const [originId, setOriginId] = useState<string | null>(null);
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
    setOriginalTitle(book?.originalTitle ?? "");
    setAuthor(book?.author ?? "");
    setArtist(book?.artist ?? "");
    setOriginId(book?.originId ?? null);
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
      originalTitle,
      author,
      artist,
      originId,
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

  /** 고른 원작으로 빈 칸만 채운다 — 이미 적은 것은 그대로 */
  const fill = (c: BookOriginCandidate) => {
    if (!originalTitle.trim()) setOriginalTitle(c.originalTitle ?? "");
    if (!author.trim()) setAuthor(c.authors.join(", "));
    if (!artist.trim()) setArtist(c.artists.join(", "));
    if (!bookType && c.bookType) setBookType(c.bookType);
    setOriginId(c.originId);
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
      <OriginFinder key={`${open}:${workId}`} workId={workId} title={title} onFill={fill} onTitle={setTitle} />
      <FormField label={t("book.originalTitle")} htmlFor="mb-original-title">
        <Input id="mb-original-title" value={originalTitle} onChange={(e) => setOriginalTitle(e.target.value)} />
      </FormField>
      <div className="media-row2">
        <FormField label={t("book.author")} htmlFor="mb-author">
          <Input id="mb-author" value={author} onChange={(e) => setAuthor(e.target.value)} />
        </FormField>
        <FormField label={t("book.artist")} htmlFor="mb-artist">
          <Input id="mb-artist" value={artist} onChange={(e) => setArtist(e.target.value)} />
        </FormField>
      </div>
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
