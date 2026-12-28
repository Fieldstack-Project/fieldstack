import { useEffect, useState } from "react";

import { formatDateTime } from "../../../apps/web/src/lib/displayPrefs";

import { t } from "./i18n";
import { infoApi } from "./infoApi";

import type { WatchService, WorkInfo } from "../types/info";

// ── 볼 수 있는 곳 (한국) ─────────────────────────────────────────────────
// TMDB 에 연결한 작품만. 자료는 JustWatch 가 주는 것이라 보이는 곳마다 출처를 밝힌다(TMDB 문서의 조건).
// 로고는 서버에 받아 둔 것만 쓴다 — 브라우저는 밖에 연결하지 않는다.

/** 카드에 보이는 로고 수 (나머지는 "+n") */
const MAX_CARD_LOGOS = 4;

// 같은 로고가 카드마다 나오므로 화면 전체에서 한 번만 받는다
const logoUrls = new Map<string, Promise<string | null>>();

function logoUrl(id: number, version: string): Promise<string | null> {
  const key = `${id}:${version}`;
  let url = logoUrls.get(key);
  if (!url) {
    url = infoApi.logoUrl(id).catch(() => null);
    logoUrls.set(key, url);
    void url.then((u) => u === null && logoUrls.delete(key));
  }
  return url;
}

/** 로고 그림 (없으면 이름 첫 글자). 이름은 부르는 쪽이 적는다 */
function ServiceLogo({ service }: { service: WatchService }) {
  const { id, name, logo } = service;
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    setUrl(null);
    if (logo) void logoUrl(id, logo).then((u) => alive && setUrl(u));
    return () => {
      alive = false;
    };
  }, [id, logo]);
  return url ? (
    <img className="media-ott-logo" src={url} alt="" title={name} />
  ) : (
    <span className="media-ott-logo media-ott-letter" title={name} aria-hidden="true">
      {[...name][0]}
    </span>
  );
}

/** 카드: 구독으로 볼 수 있는 곳의 로고 몇 개 */
export function StreamingLogos({ services }: { services: WatchService[] }) {
  if (services.length === 0) return null;
  const more = services.length - MAX_CARD_LOGOS;
  return (
    <span className="media-tile-ott" role="img" aria-label={t("watch.cardLabel", { names: services.map((s) => s.name).join(", ") })}>
      {services.slice(0, MAX_CARD_LOGOS).map((s) => (
        <ServiceLogo key={s.id} service={s} />
      ))}
      {more > 0 && <span className="media-row-sub">+{more}</span>}
    </span>
  );
}

export function JustWatchCredit() {
  return (
    <span>
      {t("watch.source")}{" "}
      <a href="https://www.justwatch.com/kr" target="_blank" rel="noopener noreferrer">
        JustWatch
      </a>
    </span>
  );
}

/** 작품 상세: 구독·대여·구매로 나눈 볼 수 있는 곳 */
export function WatchSection({ info }: { info: WorkInfo | null }) {
  if (!info || info.provider !== "tmdb" || info.expired) return null;
  const { watch } = info;
  const groups = watch ? (["flatrate", "rent", "buy"] as const).map((type) => ({ type, services: watch[type] })).filter((g) => g.services.length > 0) : [];
  return (
    <section className="media-section" aria-labelledby="media-sec-ott">
      <h3 id="media-sec-ott" className="media-section-title">{t("watch.title")}</h3>
      {!watch ? (
        <p className="media-hint">{t("watch.notYet")}</p>
      ) : (
        <>
          {groups.length === 0 ? (
            <p className="media-hint">{t("watch.none")}</p>
          ) : (
            <dl className="media-ott">
              {groups.map(({ type, services }) => (
                <div key={type}>
                  <dt>{t(`watch.type.${type}`)}</dt>
                  <dd>
                    <ul>
                      {services.map((s) => (
                        <li key={s.id}>
                          <ServiceLogo service={s} />
                          {s.name}
                        </li>
                      ))}
                    </ul>
                  </dd>
                </div>
              ))}
            </dl>
          )}
          <p className="media-ott-foot">
            <JustWatchCredit />
            <span>{t("watch.asOf", { date: formatDateTime(watch.fetchedAt) })}</span>
            {watch.link && (
              <a href={watch.link} target="_blank" rel="noopener noreferrer">
                {t("info.openPage", { source: "TMDB" })} ↗
              </a>
            )}
          </p>
        </>
      )}
    </section>
  );
}
