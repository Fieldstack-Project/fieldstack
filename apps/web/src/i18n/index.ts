import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';

import { setControlLabels } from '@fieldstack/controls';
import { setNetworkErrorText } from '@fieldstack/core/browser';

import ko from './locales/ko.json';
import en from './locales/en.json';
import { setDisplayPrefs } from '../lib/displayPrefs';
import { browserLanguages, initialLanguage, isSupportedLanguage } from './detect';

function savedLanguage(): string | undefined {
  try { return localStorage.getItem('fs_language') ?? undefined; } catch { return undefined; }
}

i18n
  .use(initReactI18next)
  .init({
    // 이 기기에 고른 언어가 없으면 브라우저 언어 (지원하지 않으면 서버 기본 언어 — applyServerDefaultLanguage). 여기서는 저장하지 않는다.
    lng: initialLanguage(savedLanguage(), browserLanguages()),
    fallbackLng: 'en',
    resources: {
      ko: { common: ko },
      en: { common: en },
    },
    defaultNS: 'common',
    interpolation: { escapeValue: false },
  });

/** 컨트롤(닫기·검색·페이지 등) 안의 짧은 문구도 지금 언어로 */
function applyControlLabels(): void {
  const t = i18n.t.bind(i18n);
  setControlLabels({
    close: t('controls.close'),
    closeNotification: t('controls.closeNotification'),
    clearSearch: t('controls.clearSearch'),
    loading: t('controls.loading'),
    more: t('controls.more'),
    info: (about) => t('controls.info', { about }),
    pinInput: t('controls.pinInput'),
    otpDigit: (n) => t('controls.otpDigit', { n }),
    showPassword: t('controls.showPassword'),
    hidePassword: t('controls.hidePassword'),
    strength: { weak: t('controls.strength.weak'), fair: t('controls.strength.fair'), strong: t('controls.strength.strong') },
    table: {
      searchPlaceholder: t('controls.table.searchPlaceholder'),
      searchLabel: t('controls.table.searchLabel'),
      region: t('controls.table.region'),
      empty: t('controls.table.empty'),
      noMatch: (query) => t('controls.table.noMatch', { query }),
      count: (count) => t('controls.table.count', { count }),
      rows: t('controls.table.rows'),
      pageSize: t('controls.table.pageSize'),
      first: t('controls.table.first'),
      prev: t('controls.table.prev'),
      next: t('controls.table.next'),
      last: t('controls.table.last'),
    },
    steps: {
      position: (current, total) => t('controls.steps.position', { current, total }),
      done: t('controls.steps.done'),
      current: t('controls.steps.current'),
    },
  });
}

/** <html lang> 도 지금 언어로 — 화면 읽기 프로그램·브라우저 번역·글꼴 고르기가 이 값을 본다 */
function applyLanguage(): void {
  applyControlLabels();
  if (typeof document !== 'undefined') document.documentElement.lang = i18n.language;
}

applyLanguage();
i18n.on('initialized', applyLanguage);
i18n.on('languageChanged', applyLanguage);

// 오프라인·서버 꺼짐 때의 문장 (모듈 화면도 이 문장을 그대로 보여 준다)
setNetworkErrorText(() => i18n.t('app.serverError'));

export default i18n;

/** 고른 언어도, 맞는 브라우저 언어도 없으면 서버 기본 언어(DEFAULT_LANGUAGE)로. 저장하지 않는다 */
export function applyServerDefaultLanguage(serverDefault: string | undefined): void {
  if (!isSupportedLanguage(serverDefault)) return;
  const lang = initialLanguage(savedLanguage(), browserLanguages(), serverDefault);
  if (lang !== i18n.language) void i18n.changeLanguage(lang);
}

/** 언어 변경 + localStorage 저장 */
export function changeLanguage(lang: string): Promise<void> {
  try { localStorage.setItem('fs_language', lang); } catch { /* ignore */ }
  // 날짜·금액 표시 언어도 같이 (lib/displayPrefs)
  if (lang === 'ko' || lang === 'en') setDisplayPrefs({ language: lang });
  return i18n.changeLanguage(lang).then(() => undefined);
}
