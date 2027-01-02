/** 수정 창의 칸 (글자 그대로) */
export interface EditFields {
  serviceName: string;
  billingCycle: string;
  startedAt: string;
  category: string;
  url: string;
  billingTimezone: string;
}

/**
 * 수정 창의 내용 → PUT /services/:id 본문. 비운 칸은 null 로 보내야 지워진다 (빼면 서버가 그대로 둔다).
 * 금액과 통화는 보내지 않는다 — 가격 이력으로 바꾼다 (구독만 바꾸면 누적이 예전 통화로 남는다).
 */
export function editRequestBody(form: EditFields, billingDay: number) {
  return {
    serviceName: form.serviceName.trim() || undefined,
    billingCycle: form.billingCycle,
    billingDay,
    startedAt: form.startedAt || undefined,
    category: form.category.trim() || null,
    url: form.url.trim() || null,
    billingTimezone: form.billingTimezone || null,
  };
}
