/** 사용자에게 그대로 보여 주는 오류 (HTTP 상태 + 코드 + 문장) */
export class MediaError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'MediaError';
  }
}
