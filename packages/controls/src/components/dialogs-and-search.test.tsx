import fs from 'node:fs';

import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { setControlLabels } from '../labels.js';
import { DataTable } from './DataTable.js';
import { Modal } from './Modal.js';
import { SearchInput } from './SearchInput.js';

const noop = () => undefined;
const idsOf = (html: string) => [...html.matchAll(/<h2[^>]* id="([^"]+)"/g)].map((m) => m[1]);

describe('창(Modal)', () => {
  it('창이 둘이어도 제목 id 가 겹치지 않고, 창마다 자기 제목과 이어진다', () => {
    const html = renderToStaticMarkup(
      <>
        <Modal open onClose={noop} title="확인">본문</Modal>
        <Modal open onClose={noop} title="관리자 PIN">본문</Modal>
      </>,
    );
    const ids = idsOf(html);
    expect(new Set(ids).size).toBe(2);
    expect([...html.matchAll(/role="dialog"[^>]*aria-labelledby="([^"]+)"/g)].map((m) => m[1])).toEqual(ids);
  });

  it('닫기 단추의 이름은 지금 언어를 따른다', () => {
    const modal = <Modal open onClose={noop} title="Edit">body</Modal>;
    expect(renderToStaticMarkup(modal)).toMatch(/aria-label="닫기"/);
    setControlLabels({ close: 'Close' });
    expect(renderToStaticMarkup(modal)).toMatch(/aria-label="Close"/);
    setControlLabels({});
  });

  it('닫을 수 없는 창에는 눌러도 소용없는 닫기 단추가 없다', () => {
    const html = renderToStaticMarkup(<Modal open dismissible={false} onClose={noop} title="복원 중">본문</Modal>);
    expect(html).toMatch(/role="dialog"/);
    expect(html).not.toMatch(/<button/);
  });
});

describe('표(DataTable)', () => {
  it('이름 없는 열(단추만 있는 열)에는 정렬 표시가 없다', () => {
    const html = renderToStaticMarkup(
      <DataTable columns={[{ key: 'a', label: '금액' }, { key: 'id', label: '', render: () => '수정' }]} rows={[{ a: 1, id: 'x' }]} />,
    );
    const heads = [...html.matchAll(/<th[ >].*?<\/th>/g)].map((m) => m[0]);
    expect(heads).toHaveLength(2);
    expect(heads[0]).toMatch(/aria-sort="none".*<svg/);
    expect(heads[1]).not.toMatch(/aria-sort|<svg|fs-dt-th-sortable/);
  });
});

describe('검색 칸(SearchInput)', () => {
  it('지우기 단추는 하나 — 브라우저가 그리는 X 는 숨긴다', () => {
    const html = renderToStaticMarkup(<SearchInput value="가" onChange={noop} />);
    expect(html.match(/<button/g)).toHaveLength(1);
    const css = fs.readFileSync(new URL('../styles/search-input.css', import.meta.url), 'utf8');
    expect(css).toMatch(/\.fs-search-wrap \.fs-input::-webkit-search-cancel-button\s*\{[^}]*appearance: none/);
  });
});
