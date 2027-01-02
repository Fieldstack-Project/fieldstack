/** 결제일까지 남은 날: D-3 · D-0, 지났으면 D+1 (다음 결제일은 매시간 옮겨지므로 잠깐 지난 날일 수 있다) */
export function dDay(days: number): string {
  return days < 0 ? `D+${-days}` : `D-${days}`;
}

/**
 * 연 결제가 돌아오는 날 (달·일을 적을 때 쓰는 날짜). 달은 다음 결제일의 달, 일은 구독의 결제일.
 * 해는 윤년으로 고정한다 — 2월 29일 결제가 28일로 보이지 않게. 그 달에 없는 날이면 말일.
 */
export function yearlyDate(nextPaymentDate: string, billingDay: number): string {
  const month = Number(nextPaymentDate.slice(5, 7));
  const last = new Date(Date.UTC(2024, month, 0)).getUTCDate();
  return `2024-${String(month).padStart(2, '0')}-${String(Math.min(billingDay, last)).padStart(2, '0')}`;
}
