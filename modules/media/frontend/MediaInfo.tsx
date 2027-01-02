import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { Alert, Button, Checkbox, Icon, Input, Modal, Progress, Spinner } from "@fieldstack/controls";

import { formatDateTime } from "../../../apps/web/src/lib/displayPrefs";

import { mainTitle, mediaApi, type MediaWorkDetail, type MediaWorkSummary, type WorkKind } from "./api";
import { t } from "./i18n";
import { infoApi, infoErrorText } from "./infoApi";
import { BlobImg } from "./MediaParts";
import { JustWatchCredit, RegionsModal } from "./MediaWatch";
import tmdbLogo from "./tmdb-logo.svg";

import { INFO_PROVIDERS } from "../types/info";
import type { InfoCandidate, InfoKind, InfoLang, InfoProviderId, InfoSearchResult, InfoStates, InfoSuggestion } from "../types/info";

// ── 작품 정보 찾기 ────────────────────────────────────────────────────
// 작품 상세의 정보 칸(InfoSection), 후보를 골라 연결하는 창(InfoFinder), 여러 작품을 한꺼번에 찾는 화면(#media/info).
// 받은 정보는 사용자가 적은 값과 따로 보여 주고, 연결은 언제나 사용자가 누를 때만 한다.

/** 서비스 이름 — 번역하지 않음 */
export const PROVIDER_NAME: Record<InfoProviderId, string> = { tmdb: "TMDB", mal: "MyAnimeList", wikidata: "Wikidata" };
/** TMDB 약관이 정한 문구 — 바꾸거나 번역하지 않음 */
export const TMDB_NOTICE = "This product uses the TMDB API but is not endorsed or certified by TMDB.";

const kindOf = (kind: WorkKind): InfoKind => (kind === "movie" ? "movie" : "tv");

export function useInfoLang(): InfoLang {
  return useTranslation("media").i18n.language.startsWith("en") ? "en" : "ko";
}

/** 출처 표시 */
export function InfoCredits({ providers, justWatch = false }: { providers: InfoProviderId[]; justWatch?: boolean }) {
  const shown = INFO_PROVIDERS.filter((p) => providers.includes(p));
  if (shown.length === 0) return null;
  const others = shown.filter((p) => p !== "tmdb");
  return (
    <div className="media-info-credits">
      {shown.includes("tmdb") && (
        <span className="media-info-tmdb">
          <img src={tmdbLogo} alt="TMDB" />
          <span lang="en">{TMDB_NOTICE}</span>
        </span>
      )}
      {others.length > 0 && <span>{t("info.source", { names: others.map((p) => (p === "wikidata" ? "Wikidata (CC0)" : PROVIDER_NAME[p])).join(" · ") })}</span>}
      {justWatch && <JustWatchCredit />}
    </div>
  );
}

/** 이 정보에 함께 밝힐 출처 — 한국어 제목을 보탰으면 Wikidata 도 */
export const sourcesOf = (c: { provider: InfoProviderId; titleLocal: string | null }): InfoProviderId[] => [c.provider, ...(c.titleLocal !== null ? (["wikidata"] as const) : [])];

/** 공급자마다 쓸 수 있는지, 꺼져 있으면 어떻게 켜는지 */
function ProviderStates({ states }: { states: InfoStates }) {
  const ready = INFO_PROVIDERS.filter((p) => states[p] === "ready");
  return (
    <div className="media-info-states">
      <ul>
        {INFO_PROVIDERS.map((p) => (
          <li key={p} className={states[p] === "ready" ? "on" : ""}>
            {PROVIDER_NAME[p]} · {t(`info.state.${states[p]}`)}
          </li>
        ))}
      </ul>
      {INFO_PROVIDERS.some((p) => states[p] === "no_key") && <p className="media-hint">{t("info.keyHelp")}</p>}
      {ready.length > 0 && <p className="media-hint">{t("info.privacy", { names: ready.map((p) => PROVIDER_NAME[p]).join(", ") })}{states.malKorean && <> {t("info.malKorean")}</>}</p>}
    </div>
  );
}

export function useInfoStates(enabled: boolean): { states: InfoStates | null; error: string | null } {
  const [states, setStates] = useState<InfoStates | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    setError(null);
    infoApi.states().then(
      (s) => alive && setStates(s),
      (e: Error) => alive && setError(e.message),
    );
    return () => {
      alive = false;
    };
  }, [enabled]);
  return { states, error };
}

const anyReady = (states: InfoStates | null): boolean => states !== null && INFO_PROVIDERS.some((p) => states[p] === "ready");

/** '2023 · 시리즈 · 시즌 2개 · 24화'. 종류를 자세히 알면(후보) 'TV'·'OVA'·'극장판' */
function factsOf(c: { year?: number | null; releaseDate?: string | null; kind: InfoKind; format?: InfoCandidate["format"]; seasons: number | null; episodes: number | null }): string {
  return [
    c.releaseDate ?? c.year ?? null,
    t(c.format ? `series.type.${c.format}` : c.kind === "movie" ? "kind.movie" : "kind.series"),
    c.seasons !== null ? t("info.seasons", { count: c.seasons }) : null,
    c.kind === "tv" && c.episodes !== null ? t("info.episodes", { count: c.episodes }) : null,
  ]
    .filter((x) => x !== null)
    .join(" · ");
}

/** owned: 이미 내 목록에 있는 작품, failed: 고른 일이 실패한 까닭 */
export function CandidateBody({ c, owned = false, failed }: { c: InfoCandidate; owned?: boolean; failed?: string }) {
  const { provider, poster } = c;
  const subs = [...new Set([c.titleLocal !== null ? c.title : null, c.originalTitle])].filter((x) => x !== null && x !== (c.titleLocal ?? c.title));
  return (
    <>
      <BlobImg
        load={poster ? () => infoApi.thumbUrl(provider, poster) : null}
        version={`${provider}:${poster ?? ""}`}
        alt={t("posterAlt", { title: c.titleLocal ?? c.title })}
        empty={c.kind === "movie" ? "film" : "tv"}
        className="media-info-thumb"
      />
      <div className="media-info-cand-body">
        <span className="media-info-cand-name">{c.titleLocal ?? c.title}</span>
        {subs.map((s) => (
          <span key={s} className="media-card-sub">{s}</span>
        ))}
        <span className="media-row-sub">{factsOf(c)}</span>
        <span className="media-tile-badges">
          <span className="media-badge">{PROVIDER_NAME[provider]}</span>
          {!c.isAnimation && <span className="media-badge">{t("info.notAnimation")}</span>}
          {owned && <span className="media-badge media-badge-owned">{t("add.owned")}</span>}
        </span>
        {failed && <p className="media-info-failed" role="alert">{failed}</p>}
      </div>
    </>
  );
}

// ── 후보를 찾아 고르는 창 ──────────────────────────────────────────────

export interface FinderTarget {
  id: string;
  title: string;
  kind: WorkKind;
}

/** 후보를 골라 작품에 연결 */
export function InfoFinder({ target, onClose, onLinked }: { target: FinderTarget | null; onClose: () => void; onLinked: (workId: string) => void }) {
  const lang = useInfoLang();
  if (!target) return null;
  return (
    <CandidateFinder
      key={target.id}
      heading={t("info.finderTitle", { title: target.title })}
      initialQuery={target.title}
      initialKind={kindOf(target.kind)}
      pickLabel="info.link"
      pickNamed="info.linkNamed"
      onClose={onClose}
      onPick={async (c) => {
        await infoApi.link(target.id, c, lang);
        onLinked(target.id);
      }}
    />
  );
}

/** 창을 닫지 않고 여러 후보를 고를 때 (고르기는 부르는 쪽이 이어서 한다) */
export interface PickMany {
  /** 이미 고른 후보인지 — 단추 대신 doneLabel 을 보여 준다 */
  picked: (c: InfoCandidate) => boolean;
  failed: (c: InfoCandidate) => string | undefined;
  doneLabel: string;
}

/** only: 이 공급자의 후보만 */
export function CandidateFinder({
  heading,
  initialQuery,
  initialKind,
  pickLabel,
  pickNamed,
  only = INFO_PROVIDERS,
  many,
  onPick,
  onClose,
}: {
  heading: string;
  initialQuery: string;
  initialKind: InfoKind;
  pickLabel: string;
  pickNamed: string;
  only?: readonly InfoProviderId[];
  many?: PickMany;
  onPick: (c: InfoCandidate) => Promise<void> | void;
  onClose: () => void;
}) {
  const lang = useInfoLang();
  const { states, error: stateError } = useInfoStates(true);
  const [query, setQuery] = useState(initialQuery);
  const [kind, setKind] = useState<InfoKind>(initialKind);
  const [result, setResult] = useState<InfoSearchResult | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // 다시 찾은 뒤에 늦게 온 답은 버린다
  const turn = useRef(0);

  const search = async () => {
    const mine = ++turn.current;
    setBusy("search");
    setError(null);
    try {
      const r = await infoApi.search(query.trim(), kind, lang);
      if (mine === turn.current) setResult({ ...r, candidates: r.candidates.filter((c) => only.includes(c.provider)) });
    } catch (e) {
      if (mine === turn.current) setError((e as Error).message);
    } finally {
      if (mine === turn.current) setBusy(null);
    }
  };

  const pick = async (c: InfoCandidate) => {
    const mine = ++turn.current;
    setBusy(`${c.provider}:${c.externalId}`);
    setError(null);
    try {
      await onPick(c);
    } catch (e) {
      if (mine === turn.current) setError((e as Error).message);
    } finally {
      if (mine === turn.current) setBusy(null);
    }
  };

  return (
    <Modal open onClose={onClose} title={heading} size="lg" footer={many && <Button variant="primary" onClick={onClose}>{t("done")}</Button>}>
      <div className="media-form">
        {(error ?? stateError) && <Alert variant="error">{error ?? stateError}</Alert>}
        {states ? <ProviderStates states={states} /> : !stateError && <Spinner />}
        <form
          className="media-info-search"
          onSubmit={(e) => {
            e.preventDefault();
            void search();
          }}
        >
          <Input aria-label={t("info.query")} value={query} maxLength={200} onChange={(e) => setQuery(e.target.value)} />
          <div className="media-seg" role="group" aria-label={t("form.kind")}>
            {(["tv", "movie"] as const).map((k) => (
              <button key={k} type="button" className={kind === k ? "on" : ""} aria-pressed={kind === k} onClick={() => setKind(k)}>
                {t(k === "movie" ? "kind.movie" : "kind.series")}
              </button>
            ))}
          </div>
          <Button type="submit" variant="primary" loading={busy === "search"} disabled={!anyReady(states) || busy !== null || query.trim() === ""}>
            {t("info.search")}
          </Button>
        </form>

        {result?.problems.map((p) => (
          <Alert key={p.provider} variant="warning">
            {PROVIDER_NAME[p.provider]}: {infoErrorText(p.code, p.error)}
          </Alert>
        ))}
        {result && result.candidates.length === 0 && <p className="media-hint">{t("info.noCandidates")}</p>}
        {result && result.candidates.length > 0 && (
          <>
            <ul className="media-info-cands">
              {result.candidates.map((c) => {
                const key = `${c.provider}:${c.externalId}`;
                return (
                  <li key={key} className="media-info-cand" tabIndex={many ? -1 : undefined}>
                    <CandidateBody c={c} failed={many?.failed(c)} />
                    {many?.picked(c) ? (
                      <span className="media-badge media-badge-owned">{t(many.doneLabel)}</span>
                    ) : (
                      <Button
                        size="sm"
                        loading={busy === key}
                        disabled={busy !== null}
                        aria-label={t(pickNamed, { title: c.titleLocal ?? c.title, source: PROVIDER_NAME[c.provider] })}
                        onClick={(e) => {
                          // 단추가 사라져도 키보드 자리가 이 줄에 남게
                          if (many) e.currentTarget.closest("li")?.focus();
                          void pick(c);
                        }}
                      >
                        {t(pickLabel)}
                      </Button>
                    )}
                  </li>
                );
              })}
            </ul>
            <InfoCredits providers={result.candidates.flatMap(sourcesOf)} />
          </>
        )}
      </div>
    </Modal>
  );
}

// ── 작품 상세의 정보 칸 ──────────────────────────────────────────────────

export function InfoSection({ work, title, onChanged }: { work: MediaWorkDetail; title: string; onChanged: () => Promise<void> }) {
  const [finder, setFinder] = useState<FinderTarget | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const info = work.info;

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      await onChanged();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="media-section" aria-labelledby="media-sec-info">
      <div className="media-section-head">
        <h3 id="media-sec-info" className="media-section-title">{t("info.title")}</h3>
        <Button size="sm" disabled={busy} onClick={() => setFinder({ id: work.id, title, kind: work.kind })}>
          {info ? t("info.change") : t("info.find")}
        </Button>
      </div>
      {error && <Alert variant="error" onClose={() => setError(null)}>{error}</Alert>}
      {!info ? (
        <p className="media-hint">{t("info.hint")}</p>
      ) : (
        <div className="media-info-box">
          {info.expired ? (
            <p className="media-hint">{t("info.expired")}</p>
          ) : (
            <>
              <dl className="media-titles">
                {info.titleLocal && <><dt>{t("info.titleLocal")}</dt><dd>{info.titleLocal}</dd></>}
                {info.title && <><dt>{t("info.name")}</dt><dd>{info.title}</dd></>}
                {info.originalTitle && <><dt>{t("info.originalTitle")}</dt><dd>{info.originalTitle}</dd></>}
                <dt>{t("info.facts")}</dt><dd>{factsOf(info)}</dd>
                {info.genres.length > 0 && <><dt>{t("info.genres")}</dt><dd>{info.genres.join(", ")}</dd></>}
              </dl>
              {info.overview && <p className="media-memo">{info.overview}</p>}
            </>
          )}
          <div className="media-info-foot">
            <a className="media-row-sub" href={info.url} target="_blank" rel="noopener noreferrer">
              {t("info.openPage", { source: PROVIDER_NAME[info.provider] })} <Icon name="external-link" size="sm" />
            </a>
            <span className="media-row-sub">{t("info.fetchedAt", { date: formatDateTime(info.fetchedAt) })}</span>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => void run(() => infoApi.refresh(work.id))}>
              {t("info.refresh")}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => {
                if (window.confirm(t("info.confirmUnlink"))) void run(() => infoApi.unlink(work.id));
              }}
            >
              {t("info.unlink")}
            </Button>
          </div>
          <InfoCredits providers={sourcesOf(info)} />
        </div>
      )}
      <InfoFinder
        target={finder}
        onClose={() => setFinder(null)}
        onLinked={() => {
          setFinder(null);
          void run(() => Promise.resolve());
        }}
      />
    </section>
  );
}

// ── 여러 작품을 한꺼번에 (#media/info) ────────────────────────────────────

/** 한 번에 묻는 작품 수 — 작게 나눠 진행을 보여 주고 중간에 멈출 수 있게 */
const CHUNK = 5;

export function MediaInfoBulk({ onBack }: { onBack: () => void }) {
  const lang = useInfoLang();
  const { states, error: stateError } = useInfoStates(true);
  const [works, setWorks] = useState<MediaWorkSummary[] | null>(null);
  const [found, setFound] = useState<Record<string, InfoSuggestion>>({});
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [linked, setLinked] = useState<Set<string>>(new Set());
  const [progress, setProgress] = useState<{ what: "find" | "link"; done: number; total: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [failed, setFailed] = useState<Record<string, string>>({});
  const [finder, setFinder] = useState<FinderTarget | null>(null);
  const [regionsOpen, setRegionsOpen] = useState(false);
  const stop = useRef(false);

  useEffect(() => {
    stop.current = false;
    mediaApi.listWorks().then(setWorks, (e: Error) => setError(e.message));
    return () => {
      stop.current = true; // 화면을 떠나면 다음 묶음은 보내지 않는다
    };
  }, []);

  const open = useMemo(() => (works ?? []).filter((w) => w.infoBrief === null), [works]);
  const left = open.filter((w) => !found[w.id] && !linked.has(w.id));
  const chosen = open.filter((w) => picked.has(w.id) && !linked.has(w.id));

  const find = async () => {
    const ids = left.map((w) => w.id);
    stop.current = false;
    setError(null);
    setProgress({ what: "find", done: 0, total: ids.length });
    try {
      for (let i = 0; i < ids.length && !stop.current; i += CHUNK) {
        const list = await infoApi.suggest(ids.slice(i, i + CHUNK), lang);
        setFound((f) => ({ ...f, ...Object.fromEntries(list.map((s) => [s.workId, s])) }));
        setPicked((p) => new Set([...p, ...list.filter((s) => s.result === "certain").map((s) => s.workId)]));
        setLinked((l) => new Set([...l, ...list.filter((s) => s.result === "linked").map((s) => s.workId)]));
        setProgress({ what: "find", done: Math.min(i + CHUNK, ids.length), total: ids.length });
      }
    } catch (e) {
      setError((e as Error).message); // 찾은 것은 남기고, 다시 누르면 나머지부터
    } finally {
      setProgress(null);
    }
  };

  const linkPicked = async () => {
    stop.current = false;
    setError(null);
    setFailed({});
    let done = 0;
    for (const w of chosen) {
      if (stop.current) break;
      setProgress({ what: "link", done, total: chosen.length });
      const c = found[w.id]?.candidate;
      if (c) {
        try {
          await infoApi.link(w.id, c, lang);
          setLinked((l) => new Set([...l, w.id]));
        } catch (e) {
          setFailed((f) => ({ ...f, [w.id]: (e as Error).message }));
        }
      }
      done++;
    }
    setProgress(null);
  };

  return (
    <div className="media-page">
      <button type="button" className="media-back" onClick={onBack}>
        <Icon name="chevron-left" /> {t("detail.back")}
      </button>
      <div className="media-header">
        <h2>{t("info.bulkTitle")}</h2>
        <Button size="sm" onClick={() => setRegionsOpen(true)}>{t("watch.regions")}</Button>
      </div>
      <p className="media-hint">{t("info.bulkIntro")}</p>
      {(error ?? stateError) && <Alert variant="error" onClose={() => setError(null)}>{error ?? stateError}</Alert>}
      {states && <ProviderStates states={states} />}

      {works === null ? (
        !error && <div className="media-loading"><Spinner /></div>
      ) : open.length === 0 ? (
        <p className="media-hint">{t(works.length === 0 ? "list.empty" : "info.bulkNone")}</p>
      ) : (
        <>
          <div className="media-info-bulk-start">
            {left.length > 0 && (
              <Button variant="primary" loading={progress?.what === "find"} disabled={!anyReady(states) || progress !== null} onClick={() => void find()}>
                {t("info.bulkFind", { count: left.length })}
              </Button>
            )}
            {progress && (
              <>
                <Progress className="media-info-progress" value={(progress.done / progress.total) * 100} label={t(`info.progress.${progress.what}`, progress)} />
                <span className="media-row-sub" role="status">{t(`info.progress.${progress.what}`, progress)}</span>
                <Button size="sm" variant="ghost" onClick={() => (stop.current = true)}>{t("info.stop")}</Button>
              </>
            )}
          </div>
          <ul className="media-import-list media-info-items">
            {open.map((w) => {
              const s = found[w.id];
              const isLinked = linked.has(w.id);
              const title = mainTitle(w);
              return (
                <li key={w.id} className="media-info-item">
                  <div className="media-info-item-head">
                    {s?.result === "certain" && !isLinked ? (
                      <Checkbox
                        id={`mi-${w.id}`}
                        label={title}
                        checked={picked.has(w.id)}
                        disabled={progress !== null}
                        onChange={(e) => {
                          const next = new Set(picked);
                          if (e.target.checked) next.add(w.id);
                          else next.delete(w.id);
                          setPicked(next);
                        }}
                      />
                    ) : (
                      <a className="media-import-link" href={`#media/${w.id}`}>{title}</a>
                    )}
                    <span className={`media-row-sub ${isLinked ? "media-info-ok" : ""}`}>{isLinked ? t("info.result.linked") : s ? t(`info.result.${s.result}`) : ""}</span>
                    {!isLinked && (
                      <button type="button" className="media-link-btn" disabled={progress !== null || !anyReady(states)} aria-label={t("info.pickNamed", { title })} onClick={() => setFinder({ id: w.id, title, kind: w.kind })}>
                        {t("info.pick")}
                      </button>
                    )}
                  </div>
                  {s?.candidate && !isLinked && <div className="media-info-cand"><CandidateBody c={s.candidate} /></div>}
                  {failed[w.id] && !isLinked && <p className="media-info-failed" role="alert">{failed[w.id]}</p>}
                </li>
              );
            })}
          </ul>
          <InfoCredits providers={Object.values(found).flatMap((s) => (s.candidate ? sourcesOf(s.candidate) : []))} />
          {chosen.length > 0 && (
            <div className="media-import-bar">
              <span>{t("info.chosen", { count: chosen.length })}</span>
              <Button variant="primary" size="sm" loading={progress?.what === "link"} disabled={progress !== null} onClick={() => void linkPicked()}>
                {t("info.linkChosen")}
              </Button>
            </div>
          )}
        </>
      )}
      <RegionsModal open={regionsOpen} onClose={() => setRegionsOpen(false)} onSaved={() => setRegionsOpen(false)} />
      <InfoFinder
        target={finder}
        onClose={() => setFinder(null)}
        onLinked={(id) => {
          setLinked((l) => new Set([...l, id]));
          setFinder(null);
        }}
      />
    </div>
  );
}
