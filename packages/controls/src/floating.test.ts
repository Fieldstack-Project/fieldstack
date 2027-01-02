import { describe, expect, it } from 'vitest';

import { placeFloating } from './floating.js';
import { stepIndex, typeaheadIndex } from './roving.js';

const view = { width: 1000, height: 600 };
const box = { width: 200, height: 100 };
const button = (left: number, top: number) => ({ left, top, width: 40, height: 32 });

describe('떠 있는 것의 자리', () => {
  it('원하는 쪽에 두고, 자리가 없으면 뒤집는다', () => {
    expect(placeFloating(button(300, 100), box, view, { side: 'bottom', align: 'start' })).toEqual({ left: 300, top: 136, side: 'bottom' });
    expect(placeFloating(button(300, 540), box, view, { side: 'bottom', align: 'start' })).toEqual({ left: 300, top: 436, side: 'top' });
    expect(placeFloating(button(300, 20), box, view, { side: 'top', align: 'start' }).side).toBe('bottom');
  });

  it('옆에도 두고, 옆에 자리가 없으면 반대쪽으로', () => {
    expect(placeFloating(button(300, 300), box, view, { side: 'right', align: 'center' })).toEqual({ left: 344, top: 266, side: 'right' });
    expect(placeFloating(button(900, 300), box, view, { side: 'right', align: 'center' })).toEqual({ left: 696, top: 266, side: 'left' });
    expect(placeFloating(button(10, 2), box, view, { side: 'right', align: 'center' })).toEqual({ left: 54, top: 8, side: 'right' });
  });

  it('끝·가운데 맞춤, 그리고 화면 밖으로 나가지 않는다', () => {
    expect(placeFloating(button(500, 100), box, view, { side: 'bottom', align: 'end' }).left).toBe(340);
    expect(placeFloating(button(500, 100), box, view, { side: 'bottom', align: 'center' }).left).toBe(420);
    expect(placeFloating(button(10, 100), box, view, { side: 'bottom', align: 'end' }).left).toBe(8);
    expect(placeFloating(button(950, 100), box, view, { side: 'bottom', align: 'start' }).left).toBe(792);
  });
});

describe('화살표로 옮겨 다니기', () => {
  const items = [{ label: '가' }, { label: '나', disabled: true }, { label: '다' }, { label: 'Delete' }];

  it('끈 항목은 건너뛰고 끝에서 돈다', () => {
    expect(stepIndex(items, 0, 1)).toBe(2);
    expect(stepIndex(items, 2, -1)).toBe(0);
    expect(stepIndex(items, 3, 1)).toBe(0);
    expect(stepIndex(items, 0, -1)).toBe(3);
  });

  it('처음·끝, 갈 곳이 없으면 -1', () => {
    expect(stepIndex(items, -1, 1)).toBe(0);
    expect(stepIndex(items, -1, -1)).toBe(3);
    expect(stepIndex([{ label: '가', disabled: true }], -1, 1)).toBe(-1);
    expect(stepIndex([], -1, 1)).toBe(-1);
  });

  it('첫 글자로 찾기 (대소문자 상관없음, 끈 항목은 빼고)', () => {
    expect(typeaheadIndex(items, 0, 'd')).toBe(3);
    expect(typeaheadIndex(items, 0, '나')).toBe(-1);
    expect(typeaheadIndex(items, 0, '가')).toBe(0);
  });
});
