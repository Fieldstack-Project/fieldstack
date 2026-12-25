import { afterEach, describe, expect, it } from 'vitest';

import { closeModalLayer, isTopModalLayer, openModalCount, openModalLayer } from './modal-stack';

// 확인 창 위에 PIN 창이 떴을 때 Esc는 PIN 창만 닫아야 한다 (F5 후속)

const opened: symbol[] = [];
function open(): symbol {
  const l = openModalLayer();
  opened.push(l);
  return l;
}

afterEach(() => {
  for (const l of opened.splice(0)) closeModalLayer(l);
});

/** Modal이 하는 것과 같게: 창마다 Esc 처리기를 두고 맨 위 창만 닫는다 */
function pressEscape(layers: Map<symbol, string>, closed: string[]) {
  for (const [layer, name] of layers) {
    if (isTopModalLayer(layer)) closed.push(name);
  }
}

describe('창 쌓임 (Esc는 맨 위 창만)', () => {
  it('두 창이 겹치면 나중에 연 창만 맨 위', () => {
    const confirm = open();
    const pin = open();
    expect(isTopModalLayer(pin)).toBe(true);
    expect(isTopModalLayer(confirm)).toBe(false);

    const closed: string[] = [];
    pressEscape(new Map([[confirm, 'confirm'], [pin, 'pin']]), closed);
    expect(closed).toEqual(['pin']);

    // PIN 창이 닫힌 뒤 Esc → 확인 창
    closeModalLayer(pin);
    const closed2: string[] = [];
    pressEscape(new Map([[confirm, 'confirm']]), closed2);
    expect(closed2).toEqual(['confirm']);
    closeModalLayer(confirm);
    expect(openModalCount()).toBe(0);
  });

  it('가운데 창이 먼저 닫혀도 순서가 맞다', () => {
    const a = open();
    const b = open();
    const c = open();
    closeModalLayer(b);
    expect(isTopModalLayer(c)).toBe(true);
    closeModalLayer(c);
    expect(isTopModalLayer(a)).toBe(true);
  });

  it('닫은 창을 또 닫아도 다른 창에 영향 없음', () => {
    const a = open();
    const b = open();
    closeModalLayer(b);
    closeModalLayer(b);
    expect(isTopModalLayer(a)).toBe(true);
    expect(openModalCount()).toBe(1);
  });
});
