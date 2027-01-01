import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import { Alert, Button, FormField, Icon, Input, Modal, Select } from "@fieldstack/controls";

import { formatDateTime } from "../../../apps/web/src/lib/displayPrefs";

import { mediaApi, type MediaLink, type MediaWorkDetail } from "./api";
import { t } from "./i18n";
import { infoApi } from "./infoApi";
import { FormModal } from "./MediaForms";

import { MAX_WATCH_REGIONS } from "../types/info";
import type { RegionWatch, WatchService, WorkInfoBrief } from "../types/info";
import { linkTo, ottOfService, ottOfUrl, savedLinkOf, type OttService, type WorkTitles } from "../types/ott";

// ── 볼 수 있는 곳 (고른 나라마다) ─────────────────────────────────────────────
// TMDB 에 연결한 작품만. 자료는 JustWatch 가 주는 것이라 보이는 곳마다 출처를 밝힌다(TMDB 문서의 조건).
// 로고는 서버에 받아 둔 것만 쓴다 — 브라우저는 사용자가 링크를 누를 때만 밖으로 나간다.
// 서비스를 누르면 어디로 가는지는 ../types/ott.ts 가 정한다.

/** 카드에 보이는 로고 수 (나머지는 "+n") */
const MAX_CARD_LOGOS = 4;

/** 고를 수 있는 나라 (TMDB 가 볼 수 있는 곳을 주는 나라 중에서) */
const REGION_CHOICES = ["KR", "JP", "US", "TW", "HK", "GB", "CA", "AU", "DE", "FR", "ES", "IT", "BR", "MX", "SG", "TH", "ID", "PH", "IN"];

function useRegionName(): (region: string) => string {
  const names = new Intl.DisplayNames([useTranslation("media").i18n.language], { type: "region", fallback: "code" });
  return (region) => names.of(region) ?? region;
}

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

/** 카드: 구독으로 볼 수 있는 곳의 로고 몇 개. 첫째로 고른 나라의 것이 아니면 나라를 작게 적는다 */
export function StreamingLogos({ streaming }: { streaming: NonNullable<WorkInfoBrief["streaming"]> }) {
  const regionName = useRegionName();
  const { region, first, services } = streaming;
  const more = services.length - MAX_CARD_LOGOS;
  return (
    <span className="media-tile-ott" role="img" aria-label={t("watch.cardLabel", { region: regionName(region), names: services.map((s) => s.name).join(", ") })}>
      {!first && <span className="media-ott-region" title={regionName(region)}>{region}</span>}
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
      <a href="https://www.justwatch.com/" target="_blank" rel="noopener noreferrer">
        JustWatch
      </a>
    </span>
  );
}

// ── 작품 상세 ─────────────────────────────────────────────────────────

/** 고치는 중인 서비스 링크. service 가 null 이면 "다른 서비스" (주소로 알아봄) */
interface LinkEdit {
  service: { ott: OttService | null; name: string } | null;
  link: MediaLink | null;
}

const hangul = (s: string | null | undefined): string | null => (s && /[가-힣]/.test(s) ? s : null);

/** 검색에 넣을 제목 — 사용자가 적은 것이 먼저, 없으면 받은 정보 */
function titlesOf(work: MediaWorkDetail): WorkTitles {
  const { info } = work;
  return {
    ko: work.titleKo ?? hangul(info?.titleLocal) ?? hangul(info?.title),
    ja: work.titleJa ?? info?.originalTitle ?? null,
    en: work.titleEn,
  };
}

/** 구독·대여·구매로 나눈 볼 수 있는 곳, 나라마다 */
export function WatchSection({ work, onChanged }: { work: MediaWorkDetail; onChanged: () => Promise<void> }) {
  const regionName = useRegionName();
  const [edit, setEdit] = useState<LinkEdit | null>(null);
  const [choosing, setChoosing] = useState(false);
  /** 나라를 바꾼 뒤 서버가 새로 받는 동안 몇 번 다시 읽는다 */
  const [checks, setChecks] = useState(0);
  const { info, links } = work;
  const watch = info && info.provider === "tmdb" && !info.expired ? info.watch : null;
  const linked = info?.provider === "tmdb" && !info.expired;
  const pending = linked && (watch === null || watch.pending.length > 0);

  useEffect(() => {
    if (checks === 0) return;
    if (!pending) return setChecks(0);
    const timer = setTimeout(() => void onChanged().finally(() => setChecks((n) => Math.max(0, n - 1))), 2000);
    return () => clearTimeout(timer);
  }, [checks, pending, onChanged]);

  // 볼 수 있는 곳의 목록에는 없지만(라프텔 등) 직접 주소를 넣은 서비스
  const listed = new Set((watch?.regions ?? []).flatMap((r) => [...r.flatrate, ...r.rent, ...r.buy].map((s) => ottOfService(s, r.region)?.key)));
  const own = new Map(links.flatMap((l) => ((ott) => (ott && !listed.has(ott.key) ? [[ott.key, ott] as const] : []))(ottOfUrl(l.url))));
  if (!linked && own.size === 0) return null;

  return (
    <section className="media-section" aria-labelledby="media-sec-ott">
      <div className="media-section-head">
        <h3 id="media-sec-ott" className="media-section-title">{t("watch.title")}</h3>
        <div className="media-head-actions">
          <Button size="sm" variant="ghost" onClick={() => setEdit({ service: null, link: null })}><Icon name="plus" /> {t("watch.addLink")}</Button>
          {linked && <Button size="sm" variant="ghost" onClick={() => setChoosing(true)}>{t("watch.regions")}</Button>}
        </div>
      </div>
      {linked && !watch && <p className="media-hint">{t(checks > 0 ? "watch.fetching" : "watch.notYet")}</p>}
      <div className="media-ott-regions">
        {watch?.regions.map((r) => (
          <RegionBlock key={r.region} name={regionName(r.region)} watch={r} work={work} onEdit={setEdit} />
        ))}
        {own.size > 0 && (
          <div className="media-ott">
            <h4>{t("watch.own")}</h4>
            <ul>
              {[...own.values()].map((ott) => {
                const link = savedLinkOf(links, ott, ott.name)!;
                return <ServiceItem key={ott.key} service={{ id: 0, name: ott.name, logo: null }} to={{ url: link.url, how: "direct" }} onEdit={() => setEdit({ service: { ott, name: ott.name }, link })} />;
              })}
            </ul>
          </div>
        )}
      </div>
      {watch && (
        <>
          {watch.pending.length > 0 && (
            <p className="media-hint">{t(checks > 0 ? "watch.fetchingRegions" : "watch.pending", { names: watch.pending.map(regionName).join(", ") })}</p>
          )}
          <p className="media-ott-foot">
            <JustWatchCredit />
            <span>{t("watch.asOf", { date: formatDateTime(watch.fetchedAt) })}</span>
          </p>
        </>
      )}
      <ServiceLinkModal
        edit={edit}
        workId={work.id}
        onClose={() => setEdit(null)}
        onDone={async () => {
          setEdit(null);
          await onChanged();
        }}
      />
      <RegionsModal
        open={choosing}
        onClose={() => setChoosing(false)}
        onSaved={() => {
          setChoosing(false);
          setChecks(8);
          void onChanged();
        }}
      />
    </section>
  );
}

function RegionBlock({ name, watch, work, onEdit }: { name: string; watch: RegionWatch; work: MediaWorkDetail; onEdit: (edit: LinkEdit) => void }) {
  const groups = (["flatrate", "rent", "buy"] as const).map((type) => ({ type, services: watch[type] })).filter((g) => g.services.length > 0);
  const titles = titlesOf(work);
  return (
    <div className="media-ott">
      <h4>{name}</h4>
      {groups.length === 0 ? (
        <p className="media-hint">{t("watch.none")}</p>
      ) : (
        <dl>
          {groups.map(({ type, services }) => (
            <div key={type}>
              <dt>{t(`watch.type.${type}`)}</dt>
              <dd>
                <ul>
                  {services.map((s) => {
                    const ott = ottOfService(s, watch.region);
                    return (
                      <ServiceItem
                        key={s.id}
                        service={s}
                        to={linkTo(s, watch.region, work.links, titles, watch.link)}
                        onEdit={() => onEdit({ service: { ott, name: s.name }, link: savedLinkOf(work.links, ott, s.name) })}
                      />
                    );
                  })}
                </ul>
              </dd>
            </div>
          ))}
        </dl>
      )}
      {watch.link && (
        <a className="media-ott-more" href={watch.link} target="_blank" rel="noopener noreferrer">
          {t("info.openPage", { source: "TMDB" })} <Icon name="external-link" size="sm" />
        </a>
      )}
    </div>
  );
}

/** 로고·이름을 누르면 새 탭으로. 어디로 가는지 이름 밑에 작게 적는다 */
function ServiceItem({ service, to, onEdit }: { service: WatchService; to: ReturnType<typeof linkTo>; onEdit: () => void }) {
  const body = (
    <>
      <ServiceLogo service={service} />
      <span className="media-ott-name">
        {service.name}
        {to && <small>{t(`watch.how.${to.how}`)}</small>}
      </span>
    </>
  );
  return (
    <li>
      {to ? (
        <a href={to.url} target="_blank" rel="noopener noreferrer">
          {body}
        </a>
      ) : (
        body
      )}
      <button type="button" className="media-ott-edit" aria-label={t("watch.editLink", { name: service.name })} title={t("watch.editLink", { name: service.name })} onClick={onEdit}>
        <Icon name="pencil" size="sm" />
      </button>
    </li>
  );
}

// ── 서비스 링크 넣기·고치기·지우기 (작품의 링크 목록에 그대로 저장) ──────────────────

function ServiceLinkModal({ edit, workId, onClose, onDone }: { edit: LinkEdit | null; workId: string; onClose: () => void; onDone: () => Promise<void> }) {
  const [url, setUrl] = useState("");
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setUrl(edit?.link?.url ?? "");
    setError(null);
  }, [edit]);
  if (!edit) return null;
  const { service, link } = edit;

  const save = async () => {
    const value = url.trim();
    if (!/^https?:\/\//i.test(value)) return setError(t("form.urlInvalid"));
    const found = ottOfUrl(value);
    if (service?.ott && found?.key !== service.ott.key) return setError(t("watch.wrongService", { name: service.name }));
    if (!service && !found) return setError(t("watch.unknownService"));
    setError(null);
    try {
      if (link) await mediaApi.updateLink(link.id, { url: value });
      else await mediaApi.addLink(workId, { linkType: "ott", label: service?.name ?? found!.name, url: value });
      await onDone();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const remove = async () => {
    try {
      await mediaApi.deleteLink(link!.id);
      await onDone();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <FormModal open title={service ? t("watch.linkTitle", { name: service.name }) : t("watch.addLink")} onClose={onClose} onSave={save} onDelete={link ? remove : undefined} error={error}>
      <FormField label={t("form.url")} htmlFor="mw-url">
        <Input id="mw-url" type="url" inputMode="url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://" />
      </FormField>
      <p className="media-hint">{t(service ? "watch.linkHint" : "watch.addLinkHint")}</p>
    </FormModal>
  );
}

// ── 받을 나라 고르기 ─────────────────────────────────────────────────────

export function RegionsModal({ open, onClose, onSaved }: { open: boolean; onClose: () => void; onSaved: () => void }) {
  const regionName = useRegionName();
  const [regions, setRegions] = useState<string[] | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let alive = true;
    setRegions(null);
    setError(null);
    infoApi.watchRegions().then(
      (r) => alive && setRegions(r.regions),
      (e: Error) => alive && setError(e.message),
    );
    return () => {
      alive = false;
    };
  }, [open]);

  if (!open) return null;

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      await infoApi.setWatchRegions(regions!);
      onSaved();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };
  const list = regions ?? [];
  const up = (i: number) => setRegions([...list.slice(0, i - 1), list[i]!, list[i - 1]!, ...list.slice(i + 1)]);

  return (
    <Modal
      open
      onClose={onClose}
      title={t("watch.regionsTitle")}
      size="sm"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>{t("cancel")}</Button>
          <Button variant="primary" loading={saving} disabled={list.length === 0} onClick={() => void save()}>{t("save")}</Button>
        </>
      }
    >
      <div className="media-form">
        {error && <Alert variant="error">{error}</Alert>}
        <p className="media-hint">{t("watch.regionsHint")}</p>
        <ol className="media-rows">
          {list.map((r, i) => (
            <li key={r} className="media-row">
              <span className="media-row-main">{regionName(r)}</span>
              {i > 0 && (
                <button type="button" className="media-link-btn" aria-label={t("watch.regionUp", { name: regionName(r) })} onClick={() => up(i)}><Icon name="chevron-up" /></button>
              )}
              {list.length > 1 && (
                <button type="button" className="media-link-btn" aria-label={t("watch.regionRemove", { name: regionName(r) })} onClick={() => setRegions(list.filter((x) => x !== r))}><Icon name="x" /></button>
              )}
            </li>
          ))}
        </ol>
        {regions && list.length < MAX_WATCH_REGIONS && (
          <Select
            aria-label={t("watch.regionAdd")}
            value=""
            onChange={(e) => e.target.value && setRegions([...list, e.target.value])}
            options={[{ value: "", label: t("watch.regionAdd") }, ...REGION_CHOICES.filter((r) => !list.includes(r)).map((r) => ({ value: r, label: regionName(r) }))]}
          />
        )}
      </div>
    </Modal>
  );
}
