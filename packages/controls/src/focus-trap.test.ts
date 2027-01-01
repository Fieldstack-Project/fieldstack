import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { trapTab } from './focus-trap.js';

// 브라우저 없이 확인하려고 필요한 만큼만 흉내 낸 요소. 실제 창에서는 Chrome 으로 눌러 확인한다.

let active: unknown = null;

class FakeNode {}
class FakeElement extends FakeNode {
  tabIndex = 0;
  shown = true;
  constructor(readonly label: string) {
    super();
  }
  getClientRects() {
    return this.shown ? [1] : [];
  }
  focus() {
    active = this;
  }
}
class FakeInput extends FakeElement {
  type = 'radio';
  name = 'mode';
  constructor(label: string, readonly checked: boolean) {
    super(label);
  }
}
class FakeRoot extends FakeElement {
  constructor(readonly items: FakeElement[]) {
    super('창');
  }
  querySelectorAll() {
    return this.items;
  }
  contains(el: unknown) {
    return el === this || this.items.some((i) => i === el);
  }
}

function press(root: FakeRoot, shiftKey = false): { moved: boolean; at: string } {
  let moved = false;
  const event = { shiftKey, preventDefault: () => { moved = true; } };
  trapTab(event as unknown as KeyboardEvent, root as unknown as HTMLElement);
  return { moved, at: (active as FakeElement).label };
}

beforeEach(() => {
  vi.stubGlobal('Node', FakeNode);
  vi.stubGlobal('HTMLInputElement', FakeInput);
  vi.stubGlobal('document', { get activeElement() { return active; } });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('창 안에서만 도는 Tab', () => {
  const close = new FakeElement('닫기');
  const input = new FakeElement('이름');
  const save = new FakeElement('저장');
  const root = new FakeRoot([close, input, save]);

  it('끝에서 처음으로, Shift+Tab 은 처음에서 끝으로', () => {
    save.focus();
    expect(press(root)).toEqual({ moved: true, at: '닫기' });
    expect(press(root, true)).toEqual({ moved: true, at: '저장' });
  });

  it('가운데에서는 브라우저가 옮기게 둔다', () => {
    input.focus();
    expect(press(root)).toEqual({ moved: false, at: '이름' });
  });

  it('초점이 창 밖이면 안으로 데려온다 (눌렀던 단추가 사라졌을 때)', () => {
    new FakeElement('뒤 화면').focus();
    expect(press(root)).toEqual({ moved: true, at: '닫기' });
  });

  it('막 열려 창 자체에 초점이 있을 때 Shift+Tab 도 밖으로 나가지 않는다', () => {
    root.focus();
    expect(press(root, true)).toEqual({ moved: true, at: '저장' });
  });

  it('누를 것이 없는 창(복원 중)에서는 창에 머문다', () => {
    const empty = new FakeRoot([]);
    empty.focus();
    expect(press(empty)).toEqual({ moved: true, at: '창' });
  });

  it('맨 끝이 라디오 묶음이면 고른 것이 끝이다', () => {
    const picked = new FakeInput('새로 만들기', true);
    const radios = new FakeRoot([close, picked, new FakeInput('잇기', false)]);
    picked.focus();
    expect(press(radios)).toEqual({ moved: true, at: '닫기' });
  });
});
