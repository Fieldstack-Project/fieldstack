import { useCallback, useEffect, useState } from "react";

import { Alert, Button, Spinner } from "@fieldstack/controls";

import { formatDateTime } from "../../../apps/web/src/lib/displayPrefs";

import type { MediaWorkDetail } from "./api";
import { t } from "./i18n";
import { infoApi, infoErrorText } from "./infoApi";
import { InfoCredits, PROVIDER_NAME } from "./MediaInfo";
import { BlobImg } from "./MediaParts";

import type { SeriesItem, WorkSeries } from "../types/series";

// ── 시리즈 구성 ───────────────────────────────────────────────────────
// 연결한 작품의 시즌·속편·전편·극장판·외전을 포스터 카드로. 보여 주기만 하고 내 기록은 바꾸지 않는다.
// 처음 열 때 한 번 서버가 공급자에서 받아 두고(번호만 보냄), 그다음부터는 받아 둔 것을 보여 준다.

export function SeriesSection({ work }: { work: MediaWorkDetail }) {
  const [series, setSeries] = useState<WorkSeries | null>(null);
  const [fetching, setFetching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { info } = work;
  const target = info && !info.expired ? `${info.provider}:${info.kind}:${info.externalId}` : null;

  const fetchAgain = useCallback(async (alive: () => boolean) => {
    setFetching(true);
    setError(null);
    try {
      const s = await infoApi.fetchSeries(work.id);
      if (alive()) setSeries(s);
    } catch (e) {
      if (alive()) setError((e as Error).message);
    } finally {
      if (alive()) setFetching(false);
    }
  }, [work.id]);

  useEffect(() => {
    setSeries(null);
    setError(null);
    setFetching(false);
    if (!target) return;
    let on = true;
    infoApi.series(work.id).then(
      (s) => {
        if (!on) return;
        setSeries(s);
        if (s.fetchedAt === null) void fetchAgain(() => on);
      },
      (e: Error) => on && setError(e.message),
    );
    return () => {
      on = false;
    };
  }, [work.id, target, fetchAgain]);

  if (!target) return null;
  const others = series?.items.some((i) => !i.current) ?? false;
  return (
    <section className="media-section" aria-labelledby="media-sec-series">
      <div className="media-section-head">
        <h3 id="media-sec-series" className="media-section-title">{t("series.title")}</h3>
        <Button size="sm" variant="ghost" loading={fetching} disabled={series === null} onClick={() => void fetchAgain(() => true)}>
          {t("info.refresh")}
        </Button>
      </div>
      {error && <Alert variant="error" onClose={() => setError(null)}>{error}</Alert>}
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
      {series && others && (
        <>
          <div className="media-tiles-wrap">
            <ul className="media-series">
              {series.items.map((item) => (
                <li key={item.id} className={`media-tile ${item.current ? "current" : ""}`}>
                  <SeriesCard workId={work.id} item={item} />
                </li>
              ))}
            </ul>
          </div>
          {series.fetchedAt && <p className="media-ott-foot">{t("info.fetchedAt", { date: formatDateTime(series.fetchedAt) })}</p>}
          <InfoCredits providers={series.providers} />
        </>
      )}
    </section>
  );
}

function SeriesCard({ workId, item }: { workId: string; item: SeriesItem }) {
  const facts = [item.year, item.episodes !== null ? t("info.episodes", { count: item.episodes }) : null].filter((x) => x !== null).join(" · ");
  return (
    <>
      <BlobImg
        load={item.posterVersion ? () => infoApi.seriesPosterUrl(workId, item.id) : null}
        version={`${item.id}:${item.posterVersion ?? ""}`}
        alt={t("posterAlt", { title: item.title })}
        empty={item.type === "movie" ? "🎞" : "📺"}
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
        <span className="media-series-links">
          {item.workId && <a href={`#media/${item.workId}`}>{t("series.mine")}</a>}
          {item.links.map((l) => (
            <a key={l.provider} href={l.url} target="_blank" rel="noopener noreferrer" aria-label={`${item.title} — ${t("info.openPage", { source: PROVIDER_NAME[l.provider] })}`}>
              {PROVIDER_NAME[l.provider]} ↗
            </a>
          ))}
        </span>
      </div>
    </>
  );
}
