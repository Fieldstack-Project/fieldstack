// 저장소 관리 화면의 카드 하나.

interface CardBackend {
  id: string;
  name: string;
  config: object;
}

/**
 * 카드의 React key — 이름·설정이 바뀌면 고치기 칸을 새 값으로 다시 채우려고 넣는다.
 * 확인한 시각·상태는 넣지 말 것: "시험"을 누를 때마다 바뀌어 카드가 새로 그려지고 방금 받은 결과가 사라진다.
 */
export function storageCardKey(b: CardBackend): string {
  return JSON.stringify([b.id, b.name, b.config]);
}
