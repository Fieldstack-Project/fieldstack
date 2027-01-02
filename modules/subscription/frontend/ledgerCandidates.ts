/** 결제와 맞을 만한 가계부 지출 */
export interface LedgerCandidate {
  entryId: string;
  date: string;
  amount: number;
  currency: string;
  description: string;
  /** 이미 다른 결제에 연결됨 */
  sourceKey: string | null;
}

/** GET …/payments/candidates 의 답. available: false 는 가계부 모듈이 꺼져 있음 */
export interface CandidatesResponse {
  available: boolean;
  candidates: LedgerCandidate[];
}

/** 보여 줄 후보와, 고를 수 있는 것이 하나뿐이면 미리 고를 거래 */
export function readCandidates(res: CandidatesResponse | undefined): { list: LedgerCandidate[]; only: string | null } {
  const list = res?.candidates ?? [];
  const free = list.filter((c) => !c.sourceKey);
  return { list, only: free.length === 1 ? free[0]!.entryId : null };
}
