// ── 개인 설정 바로 저장 ─────────────────────────────────────────────
// 고르는 즉시 화면에 보여 주고 서버에 보낸다. 요청은 한 번에 하나 — 보내는 동안 또 바꾸면 모았다가 이어서 보낸다
// (예전 값이 나중에 저장되지 않게). 실패하면 그 묶음만 마지막으로 저장된 값으로 되돌린다.

export interface PrefsSaverHandlers<T, P> {
  save: (patch: P) => Promise<T>;
  /** 지금 보여 줄 값 (저장된 값 + 아직 보내는 중인 것) */
  onChange: (view: T) => void;
  onFailed: (error: Error) => void;
}

interface Batch<P> {
  patch: P;
  settle: (saved: boolean) => void;
  done: Promise<boolean>;
}

export class PrefsSaver<T extends object, P extends Partial<T>> {
  private saved: T | null = null;
  private sending: Batch<P> | null = null;
  private waiting: Batch<P> | null = null;

  constructor(private readonly handlers: PrefsSaverHandlers<T, P>) {}

  /** 서버에서 받은 값이 있는지 */
  get ready(): boolean {
    return this.saved !== null;
  }

  /** 서버에서 받은 값 */
  setSaved(next: T): void {
    this.saved = next;
  }

  /** 로그아웃: 보내던 요청의 답이 나중에 와도 다음 사람의 화면을 바꾸지 않는다 */
  reset(): void {
    this.saved = null;
    this.sending?.settle(false);
    this.waiting?.settle(false);
    this.sending = null;
    this.waiting = null;
  }

  /** 저장되면 true, 못 했으면 false */
  push(patch: P): Promise<boolean> {
    if (!this.saved) return Promise.resolve(false);
    if (this.waiting) {
      this.waiting.patch = { ...this.waiting.patch, ...patch };
    } else {
      let settle: (saved: boolean) => void = () => {};
      const done = new Promise<boolean>((resolve) => { settle = resolve; });
      this.waiting = { patch, settle, done };
    }
    const { done } = this.waiting;
    this.show();
    if (!this.sending) void this.run();
    return done;
  }

  private show(): void {
    if (this.saved) this.handlers.onChange({ ...this.saved, ...this.sending?.patch, ...this.waiting?.patch });
  }

  private async run(): Promise<void> {
    while (this.waiting) {
      const batch: Batch<P> = this.waiting;
      this.sending = batch;
      this.waiting = null;
      let result: T | null = null;
      let error: Error | null = null;
      try {
        result = await this.handlers.save(batch.patch);
      } catch (e) {
        error = e instanceof Error ? e : new Error(String(e));
      }
      if (this.sending !== batch) return; // 그사이 로그아웃함
      this.sending = null;
      if (result) this.saved = result;
      this.show();
      if (error) this.handlers.onFailed(error);
      batch.settle(error === null);
    }
  }
}
