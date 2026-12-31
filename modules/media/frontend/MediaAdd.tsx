import { useEffect, useRef, useState } from "react";

import { Alert, Button, Modal, SearchInput, Spinner } from "@fieldstack/controls";

import { AddSearch, prefillOf, type AddSearchState, type WorkPrefill } from "./addSearch";
import { KIND_LABEL, mainTitle, mediaApi, originalLine, type MediaCategory, type MediaWorkDetail, type MediaWorkSummary } from "./api";
import { t } from "./i18n";
import { infoApi, infoErrorText } from "./infoApi";
import { CandidateBody, InfoCredits, PROVIDER_NAME, sourcesOf, useInfoLang, useInfoStates } from "./MediaInfo";
import { WorkFormModal, WorkPoster, type FilledTotal, type FoundTitle } from "./MediaParts";

import { INFO_PROVIDERS, type AddCandidate } from "../types/info";

// ── 작품 더하기: 검색부터 ───────────────────────────────────────────────
// 적는 동안 내 목록과 밖(TMDB·MyAnimeList·Wikidata)에서 찾고, 후보를 고르면 제목을 채운 편집 창을 연다.
// 저장하면 작품을 만들고 고른 후보를 연결한다. 이미 있는 작품은 "이미 있음"으로 보이고 누르면 그 작품으로 간다.

/** 한 번에 보이는 내 작품 수 */
const MINE_SHOWN = 5;

interface MediaAddProps {
  categories: MediaCategory[];
  onClose: () => void;
  onSaved: (w: MediaWorkDetail) => void;
}

export function MediaAdd({ categories, onClose, onSaved }: MediaAddProps) {
  const lang = useInfoLang();
  const { states, error: stateError } = useInfoStates(true);
  const [text, setText] = useState("");
  const [found, setFound] = useState<AddSearchState | null>(null);
  /** 편집 창: 고른 후보, 또는 직접 입력(candidate 없음) */
  const [form, setForm] = useState<{ candidate: AddCandidate | null; prefill: WorkPrefill | null; total?: FilledTotal; title?: FoundTitle } | null>(null);

  // 창 하나에 하나 — 언어를 바꾸려면 이 창을 닫아야 하므로 처음 언어를 그대로 쓴다
  const searchRef = useRef<AddSearch | null>(null);
  useEffect(() => {
    const search = new AddSearch({
      mine: (q) => mediaApi.listWorks({ q }),
      outside: (q, force) => infoApi.searchNew(q, lang, force),
      onChange: setFound,
    });
    searchRef.current = search;
    return () => search.close();
  }, [lang]);

  // 키가 필요한 곳이 하나도 켜져 있지 않으면 내 목록과 직접 입력만
  const outsideOn = states !== null && (states.tmdb === "ready" || states.mal === "ready");
  useEffect(() => searchRef.current?.setOutside(outsideOn), [outsideOn, lang]);

  const open = (workId: string) => {
    onClose();
    window.location.hash = `#media/${workId}`;
  };

  const pick = (candidate: AddCandidate) => {
    const prefill = prefillOf(candidate);
    setForm({ candidate, prefill });
    // MyAnimeList 에는 한국어 제목이 없다. 찾을 때 함께 받지 못했으면 이제 찾아 빈 칸에 채운다
    if (candidate.provider === "mal" && prefill.titleKo === "" && lang === "ko") {
      infoApi
        .koreanTitle(candidate, lang)
        .then(({ titleLocal, titleLocalFrom }) => {
          if (titleLocal === null || titleLocalFrom === null) return;
          const title = { title: titleLocal, source: PROVIDER_NAME[titleLocalFrom] };
          setForm((f) => (f?.prefill === prefill ? { ...f, candidate: { ...candidate, titleLocal, titleLocalFrom }, title } : f));
        })
        .catch(() => undefined);
    }
    if (prefill.firstType === "movie") return;
    // 창은 바로 열고, 끝난 작품이면 화수를 뒤이어 채운다. 못 받으면 빈칸 그대로 (연결할 때 다시 알려 준다)
    infoApi
      .finalEpisodes(candidate, lang)
      .then((episodes) => {
        if (episodes === null) return;
        const total = { episodes, source: PROVIDER_NAME[candidate.provider] };
        setForm((f) => (f?.prefill === prefill ? { ...f, total } : f));
      })
      .catch(() => undefined);
  };

  if (form) {
    const { candidate } = form;
    return (
      <WorkFormModal
        open
        categories={categories}
        prefill={form.prefill}
        total={form.total}
        foundTitle={form.title}
        intro={
          candidate && (
            <div className="media-add-picked">
              <div className="media-info-cand">
                <CandidateBody c={candidate} />
              </div>
              <p className="media-hint">{t("add.pickedHelp")}</p>
              <InfoCredits providers={sourcesOf(candidate)} />
            </div>
          )
        }
        onBack={() => setForm(null)}
        onClose={onClose}
        onCreated={candidate ? async (w) => void (await infoApi.link(w.id, candidate, lang)) : undefined}
        onSaved={onSaved}
      />
    );
  }

  const ready = states ? INFO_PROVIDERS.filter((p) => states[p] === "ready") : [];
  const mine = found?.mine ?? [];
  const outside = found?.outside ?? null;
  const shownMine = mine.slice(0, MINE_SHOWN);

  return (
    <Modal open onClose={onClose} title={t("form.addWork")} size="lg">
      <div className="media-form">
        <form
          className="media-add-search"
          onSubmit={(e) => {
            e.preventDefault();
            searchRef.current?.submit();
          }}
        >
          <SearchInput
            autoFocus
            maxLength={200}
            aria-label={t("add.searchLabel")}
            placeholder={t("add.placeholder")}
            value={text}
            onChange={(e) => {
              setText(e.target.value);
              searchRef.current?.type(e.target.value);
            }}
            onClear={() => {
              setText("");
              searchRef.current?.type("");
            }}
          />
          <Button type="button" onClick={() => setForm({ candidate: null, prefill: null })}>
            {t("add.manual")}
          </Button>
        </form>
        {stateError ? <Alert variant="error">{stateError}</Alert> : states && <p className="media-hint">{outsideOn ? t("add.privacy", { names: ready.map((p) => PROVIDER_NAME[p]).join(", ") }) : t("add.off")}</p>}

        {shownMine.length > 0 && (
          <section aria-labelledby="media-add-mine">
            <h3 id="media-add-mine" className="media-section-title">{t("add.mine")}</h3>
            <ul className="media-info-cands">
              {shownMine.map((w) => (
                <li key={w.id}>
                  <button type="button" className="media-info-cand media-add-mine" onClick={() => open(w.id)}>
                    <MineBody work={w} />
                  </button>
                </li>
              ))}
            </ul>
            {mine.length > MINE_SHOWN && <p className="media-hint">{t("add.mineMore", { count: mine.length - MINE_SHOWN })}</p>}
          </section>
        )}

        <div aria-live="polite" aria-busy={found?.searching ?? false}>
          {found?.searching && !outside && (
            <p className="media-add-wait">
              <Spinner size="sm" /> {t("add.searching")}
            </p>
          )}
          {found?.error && <Alert variant="error">{found.error}</Alert>}
          {outside?.held === "alias" && (
            <div className="media-add-held">
              <p className="media-hint">{t("add.heldAlias")}</p>
              <Button size="sm" loading={found?.searching ?? false} onClick={() => searchRef.current?.force()}>
                {t("add.searchAnyway")}
              </Button>
            </div>
          )}
          {outside?.problems.map((p) => (
            <Alert key={p.provider} variant="warning">
              {PROVIDER_NAME[p.provider]}: {infoErrorText(p.code, p.error)}
            </Alert>
          ))}
          {outside && outside.held === null && outside.candidates.length === 0 && <p className="media-hint">{t("add.none")}</p>}
          {(!outsideOn || outside?.held === "off") && found?.mine?.length === 0 && <p className="media-hint">{t("add.noneMine")}</p>}
        </div>

        {outside && outside.candidates.length > 0 && (
          <section aria-labelledby="media-add-found">
            <h3 id="media-add-found" className="media-section-title">{t("add.found")}</h3>
            <ul className="media-info-cands">
              {outside.candidates.map((c) => {
                const { workId } = c;
                const names = { title: c.titleLocal ?? c.title, source: PROVIDER_NAME[c.provider] };
                return (
                  <li key={`${c.provider}:${c.kind}:${c.externalId}`} className="media-info-cand">
                    <CandidateBody c={c} owned={workId !== null} />
                    {workId !== null ? (
                      <Button size="sm" variant="ghost" aria-label={t("add.openNamed", names)} onClick={() => open(workId)}>
                        {t("add.open")}
                      </Button>
                    ) : (
                      <Button size="sm" aria-label={t("add.pickNamed", names)} onClick={() => pick(c)}>
                        {t("add.pick")}
                      </Button>
                    )}
                  </li>
                );
              })}
            </ul>
          </section>
        )}
        <InfoCredits providers={[...(outside?.candidates ?? []).flatMap(sourcesOf), ...shownMine.flatMap((w) => (w.infoBrief ? [w.infoBrief.provider] : []))]} />
      </div>
    </Modal>
  );
}

function MineBody({ work }: { work: MediaWorkSummary }) {
  return (
    <>
      <WorkPoster work={work} className="media-info-thumb" />
      <span className="media-info-cand-body">
        <span className="media-info-cand-name">{mainTitle(work)}</span>
        {originalLine(work) && <span className="media-card-sub">{originalLine(work)}</span>}
        {work.aliases.length > 0 && <span className="media-row-sub">{t("add.aliases", { names: work.aliases.join(", ") })}</span>}
        <span className="media-tile-badges">
          <span className="media-badge">{KIND_LABEL[work.kind]}</span>
          <span className="media-badge media-badge-owned">{t("add.owned")}</span>
        </span>
      </span>
    </>
  );
}
