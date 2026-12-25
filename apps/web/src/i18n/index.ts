import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';

import ko from './locales/ko.json';
import en from './locales/en.json';
import { setDisplayPrefs } from '../lib/displayPrefs';
import { browserLanguages, initialLanguage } from './detect';

const savedLang = (() => {
  try { return localStorage.getItem('fs_language') ?? undefined; } catch { return undefined; }
})();

i18n
  .use(initReactI18next)
  .init({
    // 이 기기에 고른 언어가 없으면 브라우저 언어 (지원하지 않으면 en). 여기서는 저장하지 않는다.
    lng: initialLanguage(savedLang, browserLanguages()),
    fallbackLng: 'en',
    resources: {
      ko: { common: ko },
      en: { common: en },
    },
    defaultNS: 'common',
    interpolation: { escapeValue: false },
  });

export default i18n;

/** 언어 변경 + localStorage 저장 */
export function changeLanguage(lang: string): Promise<void> {
  try { localStorage.setItem('fs_language', lang); } catch { /* ignore */ }
  // 날짜·금액 표시 언어도 같이 (lib/displayPrefs)
  if (lang === 'ko' || lang === 'en') setDisplayPrefs({ language: lang });
  return i18n.changeLanguage(lang).then(() => undefined);
}
