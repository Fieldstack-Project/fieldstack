import { useTranslation } from "react-i18next";

import { Icon } from "@fieldstack/controls";

import { SettingsRow, SettingsSection } from "../../../apps/web/src/components/SettingsSection";

import { PROVIDER_NAME, TMDB_NOTICE } from "./MediaInfo";
import tmdbLogo from "./tmdb-logo.svg";

import "./media.css";

// ── 설정 → 앱 정보의 "미디어 정보 출처" ─────────────────────────────────
// 작품 정보를 주는 곳의 약관이 정한 표시. 화면마다 보이는 출처(InfoCredits)는 그대로 두고, 여기에 모아서 한 번 더 밝힌다.
// 지키는 내용은 backend/info/ 의 공급자 파일 머리말이 기준 — 보관 기한을 바꾸면 여기 문구도 고칠 것.

const LINKS = {
  tmdb: "https://www.themoviedb.org/api-terms-of-use",
  mal: "https://myanimelist.net/static/apiagreement.html",
  wikidata: "https://www.wikidata.org/wiki/Wikidata:Licensing",
  justwatch: "https://www.justwatch.com/",
} as const;

export function MediaAbout() {
  const { t } = useTranslation("media");
  const link = (to: keyof typeof LINKS, name: string) => (
    <a className="settings-link" href={LINKS[to]} target="_blank" rel="noopener noreferrer" aria-label={t(to === "justwatch" ? "about.siteNamed" : "about.termsNamed", { name })}>
      {t(to === "justwatch" ? "about.site" : "about.terms")}
      <Icon name="external-link" size="sm" />
    </a>
  );
  return (
    <SettingsSection id="media-sources" title={t("about.title")} description={t("about.desc")}>
      <ul className="settings-card">
        <SettingsRow
          label={<img className="media-about-tmdb" src={tmdbLogo} alt={PROVIDER_NAME.tmdb} />}
          hint={<><span lang="en">{TMDB_NOTICE}</span> {t("about.tmdb")}</>}
        >
          {link("tmdb", PROVIDER_NAME.tmdb)}
        </SettingsRow>
        <SettingsRow label={PROVIDER_NAME.mal} hint={t("about.mal")}>{link("mal", PROVIDER_NAME.mal)}</SettingsRow>
        <SettingsRow label={PROVIDER_NAME.wikidata} hint={t("about.wikidata")}>{link("wikidata", PROVIDER_NAME.wikidata)}</SettingsRow>
        <SettingsRow label="JustWatch" hint={t("about.justwatch")}>{link("justwatch", "JustWatch")}</SettingsRow>
      </ul>
    </SettingsSection>
  );
}
