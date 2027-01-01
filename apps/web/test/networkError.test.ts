import { afterEach, describe, expect, it, vi } from 'vitest';

import { apiCall } from '@fieldstack/core/browser';

import i18n from '../src/i18n/index';
import en from '../src/i18n/locales/en.json';
import ko from '../src/i18n/locales/ko.json';

// 오프라인·서버 꺼짐 때 모듈 화면은 오류의 message 를 그대로 보여 준다 → 지금 언어의 문구여야 한다

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('서버에 닿지 못했을 때의 문장', () => {
  it('지금 언어를 따르고, 언어를 바꾸면 함께 바뀐다', async () => {
    vi.stubGlobal('fetch', () => Promise.reject(new TypeError('Failed to fetch')));
    await i18n.changeLanguage('ko');
    await expect(apiCall('/api/media/works')).rejects.toThrow(ko.app.serverError);
    await i18n.changeLanguage('en');
    await expect(apiCall('/api/media/works')).rejects.toThrow(en.app.serverError);
  });
});
