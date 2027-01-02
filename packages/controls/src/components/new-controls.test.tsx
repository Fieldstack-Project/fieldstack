import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { Drawer } from './Drawer.js';
import { EmptyState } from './EmptyState.js';
import { FormField } from './FormField.js';
import { Icon } from './Icon.js';
import { InfoTip } from './InfoTip.js';
import { Menu } from './Menu.js';
import { Tabs } from './Tabs.js';
import { Tooltip } from './Tooltip.js';

const noop = () => undefined;

describe('아이콘', () => {
  it('이름이 없으면 숨기고, 있으면 읽어 준다', () => {
    expect(renderToStaticMarkup(<Icon name="x" />)).toMatch(/aria-hidden="true"/);
    const named = renderToStaticMarkup(<Icon name="triangle-alert" label="확인 필요" />);
    expect(named).toMatch(/role="img"/);
    expect(named).toMatch(/aria-label="확인 필요"/);
    expect(named).not.toMatch(/aria-hidden/);
  });

  it('예전처럼 이모지를 넘긴 EmptyState 도 깨지지 않고 기본 아이콘을 그린다', () => {
    const html = renderToStaticMarkup(<EmptyState icon="📦" title="없음" />);
    expect(html).toMatch(/<svg/);
    expect(html).not.toMatch(/📦/);
  });
});

describe('탭', () => {
  it('고른 탭만 Tab 키로 들어오고, 내용과 이어져 있다', () => {
    const html = renderToStaticMarkup(
      <Tabs label="보기" items={[{ id: 'a', label: '가' }, { id: 'b', label: '나' }]} value="b" onChange={noop}>
        내용
      </Tabs>,
    );
    const tabs = [...html.matchAll(/<button[^>]*role="tab"[^>]*>/g)].map((m) => m[0]);
    expect(tabs.map((t) => /tabindex="(-?\d)"/.exec(t)?.[1])).toEqual(['-1', '0']);
    expect(tabs.map((t) => /aria-selected="(\w+)"/.exec(t)?.[1])).toEqual(['false', 'true']);
    const panel = /<div[^>]*role="tabpanel"[^>]*>/.exec(html)?.[0] ?? '';
    expect(/aria-controls="([^"]+)"/.exec(tabs[1]!)?.[1]).toBe(/ id="([^"]+)"/.exec(panel)?.[1]);
    expect(/aria-labelledby="([^"]+)"/.exec(panel)?.[1]).toBe(/ id="([^"]+)"/.exec(tabs[1]!)?.[1]);
  });
});

describe('메뉴·도움말·서랍', () => {
  it('점 세 개 단추에는 이름이 있고, 닫혀 있으면 항목이 없다', () => {
    const html = renderToStaticMarkup(<Menu items={[{ id: 'a', label: '고치기', onSelect: noop }]} />);
    expect(html).toMatch(/aria-label="더 보기"/);
    expect(html).toMatch(/aria-expanded="false"/);
    expect(html).not.toMatch(/고치기/);
  });

  it('도움말은 원래 설명을 지우지 않고 덧붙인다', () => {
    const html = renderToStaticMarkup(
      <Tooltip text="도움말">
        <button type="button" aria-describedby="other">단추</button>
      </Tooltip>,
    );
    const id = /role="tooltip"/.test(html) ? / id="([^"]+)"/.exec(html)?.[1] : undefined;
    expect(html).toContain(`aria-describedby="other ${id}"`);
  });

  it('(i) 는 무엇의 설명인지 이름이 있고, 설명 글과 이어져 있다', () => {
    const html = renderToStaticMarkup(<InfoTip about="시간대" text="시각에만 적용됩니다." />);
    const button = /<button[^>]*>/.exec(html)?.[0] ?? '';
    expect(button).toContain('type="button"');
    expect(button).toContain('aria-label="시간대 설명"');
    const tip = /<span[^>]*role="tooltip"[^>]*>/.exec(html)?.[0] ?? '';
    expect(/aria-describedby="([^"]+)"/.exec(button)?.[1]).toBe(/ id="([^"]+)"/.exec(tip)?.[1]);
    expect(html).toContain('시각에만 적용됩니다.');
  });

  it('입력 칸 이름 옆의 (i) 는 <label> 밖에 있다 (눌러도 칸으로 초점이 가지 않게)', () => {
    const html = renderToStaticMarkup(<FormField label="주소" htmlFor="a" info="설명"><input id="a" /></FormField>);
    expect(/<label[^>]*>(.*?)<\/label>/.exec(html)?.[1]).toBe('주소');
    expect(html).toContain('aria-label="주소 설명"');
    expect(renderToStaticMarkup(<FormField label="주소"><input /></FormField>)).not.toContain('<button');
  });

  it('서랍은 닫혀 있으면 아무것도 그리지 않고, 열면 이름 있는 창이다', () => {
    expect(renderToStaticMarkup(<Drawer open={false} onClose={noop} title="고치기">본문</Drawer>)).toBe('');
    const html = renderToStaticMarkup(<Drawer open onClose={noop} title="고치기">본문</Drawer>);
    expect(html).toMatch(/role="dialog" aria-modal="true" aria-labelledby="/);
  });
});
