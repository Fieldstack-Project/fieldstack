import { BOOK_TYPE_LABEL, KIND_LABEL, STATUS_LABEL, bookCount, entryName, mainTitle, originalLine, progressText, type MediaCategory, type MediaWorkSummary } from "./api";
import { t } from "./i18n";
import { WorkPoster } from "./MediaParts";
import { StreamingLogos } from "./MediaWatch";

import { isMovieEntry } from "../types/series";

// ── 카드 보기 (포스터 + 제목 + 상태 + 볼 수 있는 곳 + 원작 보유) ─────────────────────────────
//
// 넓은 화면은 한 줄 2~3개(포스터 왼쪽), 휴대폰 폭은 한 줄 2개(포스터 위). 칸 수는 media.css 가 정한다.

export type MediaViewMode = "cards" | "list";

const VIEW_KEY = "fs_media_view";

/** 이 브라우저에서 마지막으로 고른 보기 (처음에는 카드) */
export function loadViewMode(): MediaViewMode {
  try {
    return localStorage.getItem(VIEW_KEY) === "list" ? "list" : "cards";
  } catch {
    return "cards";
  }
}

export function saveViewMode(mode: MediaViewMode): void {
  try {
    localStorage.setItem(VIEW_KEY, mode);
  } catch {
    /* 저장하지 못해도 화면은 바뀜 */
  }
}

/** 카드에 보이는 항목 수 (나머지는 "+n") */
const MAX_ENTRIES = 3;

export function MediaCards({ works, catById }: { works: MediaWorkSummary[]; catById: Map<string, MediaCategory> }) {
  return (
    <div className="media-tiles-wrap">
      <ul className="media-tiles">
        {works.map((w) => (
          <li key={w.id}>
            <MediaTile work={w} catById={catById} />
          </li>
        ))}
      </ul>
    </div>
  );
}

function MediaTile({ work: w, catById }: { work: MediaWorkSummary; catById: Map<string, MediaCategory> }) {
  const more = w.entries.length - MAX_ENTRIES;
  const originals = w.books.filter((b) => b.isOriginal);
  const original = originalLine(w);
  const categories = w.categoryIds.map((id) => catById.get(id)).filter((c) => c !== undefined);
  return (
    <a className="media-tile" href={`#media/${w.id}`}>
      <WorkPoster work={w} className="media-tile-poster" />
      <div className="media-tile-body">
        <span className="media-tile-name">{mainTitle(w)}</span>
        {original && <span className="media-tile-original">{original}</span>}
        <div className="media-tile-badges">
          <span className="media-badge">{KIND_LABEL[w.kind]}</span>
          {categories.map((c) => (
            <span key={c.id} className="media-cat-badge" style={{ borderColor: c.color ?? undefined, color: c.color ?? undefined }}>
              {c.name}
            </span>
          ))}
        </div>
        <ul className="media-tile-entries">
          {w.entries.slice(0, MAX_ENTRIES).map((e) => (
            <li key={e.id}>
              <span className="media-tile-entry">{entryName(e)}</span>
              <span className={`media-tile-status st-${e.status}`}>{e.status === "watching" || isMovieEntry(e) ? progressText(e) || STATUS_LABEL[e.status] : STATUS_LABEL[e.status]}</span>
            </li>
          ))}
          {more > 0 && <li className="media-tile-more">{t("cards.moreEntries", { count: more })}</li>}
        </ul>
        {w.infoBrief?.streaming && <StreamingLogos streaming={w.infoBrief.streaming} />}
        {originals.length > 0 && (
          <div className="media-tile-books">
            {originals.map((b) => (
              <span key={b.id}>
                {b.bookType ? t("book.originalTyped", { type: BOOK_TYPE_LABEL[b.bookType] }) : t("book.original")} {bookCount(b)}
              </span>
            ))}
          </div>
        )}
      </div>
    </a>
  );
}
