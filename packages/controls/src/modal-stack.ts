// 열린 창(Modal)의 쌓인 순서. Esc는 맨 위 창 하나만 닫아야 한다
// (예: 확인 창 위에 관리자 PIN 창이 떴을 때 Esc → PIN 창만 닫힘).
// 창마다 document에 keydown을 다는 것은 그대로 두고, 맨 위 창만 반응하게 한다.

export type ModalLayer = symbol;

const layers: ModalLayer[] = [];

/** 창이 열릴 때 부른다. 돌려받은 값을 닫을 때 넘긴다. */
export function openModalLayer(): ModalLayer {
  const layer: ModalLayer = Symbol('modal');
  layers.push(layer);
  return layer;
}

/** 창이 닫히거나 사라질 때 부른다 (가운데 창이 먼저 닫혀도 된다). */
export function closeModalLayer(layer: ModalLayer): void {
  const i = layers.lastIndexOf(layer);
  if (i >= 0) layers.splice(i, 1);
}

/** 이 창이 지금 맨 위인지 */
export function isTopModalLayer(layer: ModalLayer): boolean {
  return layers.length > 0 && layers[layers.length - 1] === layer;
}

/** 시험용: 열린 창 수 */
export function openModalCount(): number {
  return layers.length;
}
