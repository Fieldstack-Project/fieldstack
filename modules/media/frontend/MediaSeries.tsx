import { useCallback, useEffect, useRef, useState } from "react";

import { Alert, Button, Icon, Modal, Spinner } from "@fieldstack/controls";

import { formatDateTime } from "../../../apps/web/src/lib/displayPrefs";

import { entryName, mainTitle, mediaApi, recordText, type MediaEntry, type MediaWorkDetail } from "./api";
import { t } from "./i18n";
import { infoApi, infoErrorText } from "./infoApi";
import { CandidateFinder, InfoCredits, PROVIDER_NAME } from "./MediaInfo";
import { BlobImg } from "./MediaParts";
import { AddQueue, NO_ADDS } from "./seriesAdds";

import { entryFor, seriesKeyOf, seriesProgress } from "../types/series";
import type { SeriesItem, WorkSeries } from "../types/series";

// ── 시리즈 구성 ───────────────────────────────────────────────────────
// 연결한 작품의 시즌·속편·전편·극장판·외전을 포스터 카드로, 카드마다 내 시청 기록과 함께.
// 처음 열 때 한 번 서버가 공급자에서 받아 두고(번호만 보냄), 그다음부터는 받아 둔 것을 보여 준다.
// 확실한 짝은 서버가 이어 두고, 나머지는 카드에서 고른다. 항목에 적은 값은 여기서 바꾸지 않는다.

export interface SeriesState {
  series: WorkSeries | null;
  fetching: boolean;
  error: string | null;
  clearError: () => void;
  /** 공급자에서 다시 받기 */
  refetch: () => void;
  /** 잇기·풀기·더하기·빼기 — 답으로 온 구성으로 바꾸고 작품도 다시 읽는다 (오류는 그대로 던짐) */
  change: (fn: () => Promise<WorkSeries>) => Promise<void>;
}

/** 항목에 적힌 짝이 시리즈 구성과 다른지 — 구성을 읽을 때 새로 이어졌을 수 있다 */
function outOfDate(work: MediaWorkDetail, series: WorkSeries): boolean {
  return series.items.some((i) =>
    i.entryIds.some((id) => {
      const e = work.entries.find((x) => x.id === id);
      return e !== undefined && (e.series === null || (i.type !== "movie" && i.entryIds.length === 1 && e.series.episodes !== i.episodes));
    }),
  );
}

export function useSeries(work: MediaWorkDetail | null, reload: () => Promise<void>): SeriesState {
  const [series, setSeries] = useState<WorkSeries | null>(null);
  const [fetching, setFetching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const info = work?.info;
  const workId = work?.id ?? null;
  const target = info && !info.expired ? `${info.provider}:${info.kind}:${info.externalId}` : null;
  /** 짝을 정하는 데 쓰는 값 — 바뀌면 받아 둔 구성을 다시 읽는다 */
  const entries = work?.entries.map((e) => [e.id, e.entryType, e.seqNumber, e.label, e.title, e.totalEpisodes].join("/")).join("|") ?? "";
  const latest = useRef(work);
  latest.current = work;
  // 다른 작품으로 옮긴 뒤에 온 답은 버린다
  const shown = useRef("");
  shown.current = `${workId}:${target}`;

  const receive = useCallback(async (id: string, fresh: boolean): Promise<void> => {
    const mine = shown.current;
    if (fresh) setFetching(true);
    try {
      const s = await (fresh ? infoApi.fetchSeries(id) : infoApi.series(id));
      if (mine !== shown.current) return;
      setError(null);
      setSeries(s);
      if (s.fetchedAt === null && !fresh) await receive(id, true);
      else if (latest.current && outOfDate(latest.current, s)) await reload();
    } catch (e) {
      if (mine === shown.current) setError((e as Error).message);
    } finally {
      if (fresh && mine === shown.current) setFetching(false);
    }
  }, [reload]);

  useEffect(() => {
    setSeries(null);
    setError(null);
    setFetching(false);
  }, [workId, target]);
  useEffect(() => {
    if (workId && target) void receive(workId, false);
  }, [workId, target, entries, receive]);

  return {
    series,
    fetching,
    error,
    clearError: () => setError(null),
    refetch: () => void (workId && receive(workId, true)),
    change: async (fn) => {
      const mine = shown.current;
      const s = await fn();
      if (mine !== shown.current) return;
      setSeries(s);
      await reload();
    },
  };
}

/** 작품 전체 진행 한 줄 ('시즌 3개 중 2개 완료 · 전체 39화 중 31화 · 극장판 4편 중 1편 봄') */
export function SeriesProgressLine({ work, series }: { work: MediaWorkDetail; series: WorkSeries | null }) {
  const p = series && seriesProgress(series.items, work.entries, new Date().getFullYear());
  if (!p) return null;
  const episodes = p.seasons.total === 0 ? null : p.episodes.total !== null ? t("series.progress.episodes", p.episodes) : t("series.progress.watched", { watched: p.episodes.watched });
  const parts = [
    p.seasons.total > 0 ? t("series.progress.seasons", p.seasons) : null,
    episodes,
    p.movies.total > 0 ? t("series.progress.movies", p.movies) : null,
  ].filter((x) => x !== null);
  const skipped = p.episodes.skipped > 0 ? t("series.progress.skipped", { count: p.episodes.skipped }) : null;
  return parts.length > 0 ? (
    <p className="media-series-progress">
      {parts.map((x) => (
        <span key={x}>
          {x}
          {x === episodes && skipped && <> <span className="media-skipped">({skipped})</span></>}
        </span>
      ))}
    </p>
  ) : null;
}

export function SeriesSection({ work, state }: { work: MediaWorkDetail; state: SeriesState }) {
  const { series, fetching, error } = state;
  const [pairing, setPairing] = useState<SeriesItem | null>(null);
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  // 더하기는 창을 닫은 뒤에도 이어진다 (이 구역은 작품마다 따로라 work.id 가 바뀌지 않는다)
  const [adds, setAdds] = useState(NO_ADDS);
  const latest = useRef(state);
  latest.current = state;
  const [queue] = useState(() => new AddQueue((c) => latest.current.change(() => infoApi.addSeriesItem(work.id, c)), setAdds));

  const run = async (id: string, fn: () => Promise<WorkSeries>, done?: () => void) => {
    setBusy(id);
    setFailed(null);
    try {
      await state.change(fn);
      done?.();
    } catch (e) {
      setFailed((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const record = (item: SeriesItem) =>
    run(item.id, async () => {
      const fields = entryFor(item);
      await mediaApi.addEntry(work.id, { ...fields, label: fields.entryType === "season" && fields.seqNumber !== null ? t("series.seasonLabel", { n: fields.seqNumber }) : null, seriesItemId: item.id });
      return infoApi.series(work.id);
    });

  if (!work.info || work.info.expired) return null;
  const others = series?.items.some((i) => !i.current) ?? false;
  return (
    <section className="media-section" aria-labelledby="media-sec-series">
      <div className="media-section-head">
        <h3 id="media-sec-series" className="media-section-title">{t("series.title")}</h3>
        <div className="media-head-actions">
          <Button size="sm" disabled={series === null || fetching} onClick={() => setAdding(true)}><Icon name="plus" /> {t("series.add")}</Button>
          <Button size="sm" variant="ghost" loading={fetching} disabled={series === null || adds.pending.size > 0} onClick={state.refetch}>
            {t("info.refresh")}
          </Button>
        </div>
      </div>
      {(error ?? failed) && <Alert variant="error" onClose={() => (error ? state.clearError() : setFailed(null))}>{error ?? failed}</Alert>}
      {!adding && adds.failed.size > 0 && (
        <Alert variant="error" onClose={() => queue.clearFailed()}>
          {[...adds.failed].map(([key, f]) => (
            <div key={key}>{t("series.addFailed", f)}</div>
          ))}
        </Alert>
      )}
      {series?.problems.map((p) => (
        <Alert key={p.provider} variant="warning">
          {PROVIDER_NAME[p.provider]}: {infoErrorText(p.code, p.error)}
        </Alert>
      ))}
      {fetching && !others && (
        <p className="media-hint" role="status">
          <Spinner size="sm" /> {t("series.fetching")}
        </p>
      )}
      {!fetching && series && !others && !error && <p className="media-hint">{t("series.none")}</p>}
      {series && series.items.length > 0 && (
        <>
          <div className="media-tiles-wrap">
            <ul className="media-series">
              {series.items.map((item) => (
                <li key={item.id} className={`media-tile ${item.current ? "current" : ""}`}>
                  <SeriesCard
                    work={work}
                    item={item}
                    busy={busy === item.id}
                    onRecord={() => void record(item)}
                    onPair={() => setPairing(item)}
                    onRemove={() => {
                      if (window.confirm(t("series.confirmRemove", { title: item.title }))) void run(item.id, () => infoApi.removeSeriesItem(work.id, item.id));
                    }}
                  />
                </li>
              ))}
            </ul>
          </div>
          {series.fetchedAt && <p className="media-ott-foot">{t("info.fetchedAt", { date: formatDateTime(series.fetchedAt) })}</p>}
          <InfoCredits providers={series.providers} />
        </>
      )}

      {pairing && (
        <PairModal
          work={work}
          item={pairing}
          busy={busy}
          onClose={() => setPairing(null)}
          onPair={(entryId, paired) => void run(entryId, () => infoApi.pairEntry(work.id, entryId, paired ? null : pairing.id), () => setPairing(null))}
        />
      )}
      {adding && (
        <CandidateFinder
          heading={t("series.addTitle")}
          initialQuery={mainTitle(work)}
          initialKind="movie"
          pickLabel="series.addPick"
          pickNamed="series.addNamed"
          only={["tmdb", "mal"]}
          many={{
            picked: (c) => adds.pending.has(seriesKeyOf(c)) || (series?.keys.includes(seriesKeyOf(c)) ?? false),
            failed: (c) => adds.failed.get(seriesKeyOf(c))?.error,
            doneLabel: "series.added",
          }}
          onClose={() => {
            queue.clearFailed();
            setAdding(false);
          }}
          onPick={(c) => queue.push(c)}
        />
      )}
    </section>
  );
}

/** 카드를 내 항목과 잇거나 푸는 창 */
function PairModal({ work, item, busy, onClose, onPair }: { work: MediaWorkDetail; item: SeriesItem; busy: string | null; onClose: () => void; onPair: (entryId: string, paired: boolean) => void }) {
  return (
    <Modal open onClose={onClose} title={t("series.pairTitle", { title: item.title })} size="sm">
      <p className="media-hint">{t("series.pairHint")}</p>
      <ul className="media-pair-list">
        {work.entries.map((e) => {
          const paired = item.entryIds.includes(e.id);
          const label = t(paired ? "series.unpair" : "series.pairThis");
          return (
            <li key={e.id} className={paired ? "on" : ""}>
              <span>
                {entryName(e)}
                <small>
                  {recordText(e)}
                  {!paired && e.series && ` · ${t("series.pairedElsewhere")}`}
                </small>
              </span>
              <Button size="sm" variant={paired ? "ghost" : "secondary"} loading={busy === e.id} disabled={busy !== null} aria-label={`${entryName(e)} — ${label}`} onClick={() => onPair(e.id, paired)}>
                {label}
              </Button>
            </li>
          );
        })}
      </ul>
    </Modal>
  );
}

function SeriesCard({ work, item, busy, onRecord, onPair, onRemove }: { work: MediaWorkDetail; item: SeriesItem; busy: boolean; onRecord: () => void; onPair: () => void; onRemove: () => void }) {
  const facts = [item.year, item.episodes !== null && item.type !== "movie" ? t("info.episodes", { count: item.episodes }) : null].filter((x) => x !== null).join(" · ");
  const mine = item.entryIds.flatMap((id): MediaEntry[] => work.entries.filter((e) => e.id === id));
  const named = (action: string) => `${item.title} — ${action}`;
  return (
    <>
      <BlobImg
        load={item.posterVersion ? () => infoApi.seriesPosterUrl(work.id, item.id) : null}
        version={`${item.id}:${item.posterVersion ?? ""}`}
        alt={t("posterAlt", { title: item.title })}
        empty={item.type === "movie" ? "film" : "tv"}
        className="media-tile-poster"
      />
      <div className="media-tile-body">
        <span className="media-tile-badges">
          {item.current && <span className="media-badge media-series-current">{t("series.current")}</span>}
          {item.type !== "other" && <span className="media-badge">{t(`series.type.${item.type}`)}</span>}
          {item.relation && <span className="media-badge">{t(`series.relation.${item.relation}`)}</span>}
        </span>
        <span className="media-tile-name">{item.title}</span>
        {item.originalTitle && <span className="media-tile-original" title={item.originalTitle}>{item.originalTitle}</span>}
        {facts && <span className="media-row-sub">{facts}</span>}
        <span className="media-series-record">
          {mine.map((e) => (
            <span key={e.id} className={`media-tile-status st-${e.status}`}>
              {mine.length > 1 && `${entryName(e)} `}
              {recordText(e)}
            </span>
          ))}
          {mine.length === 0 && !item.workId && <span className="media-tile-status">{t("series.noRecord")}</span>}
        </span>
        <span className="media-series-actions">
          {item.workId && <a href={`#media/${item.workId}`}>{t("series.mine")}</a>}
          {mine.length === 0 && !item.workId && (
            <Button size="sm" loading={busy} aria-label={named(t("series.addRecord"))} onClick={onRecord}>{t("series.addRecord")}</Button>
          )}
          {work.entries.length > 0 && (
            <button type="button" className="media-link-btn" disabled={busy} aria-label={named(t(mine.length > 0 ? "series.changePair" : "series.pair"))} onClick={onPair}>
              {t(mine.length > 0 ? "series.changePair" : "series.pair")}
            </button>
          )}
          {item.added && (
            <button type="button" className="media-link-btn" disabled={busy} aria-label={named(t("series.remove"))} onClick={onRemove}>{t("series.remove")}</button>
          )}
        </span>
        <span className="media-series-links">
          {item.links.map((l) => (
            <a key={l.provider} href={l.url} target="_blank" rel="noopener noreferrer" aria-label={named(t("info.openPage", { source: PROVIDER_NAME[l.provider] }))}>
              {PROVIDER_NAME[l.provider]} <Icon name="external-link" size="sm" />
            </a>
          ))}
        </span>
      </div>
    </>
  );
}
