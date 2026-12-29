import type { InfoCandidate } from "../types/info";
import { seriesKeyOf } from "../types/series";

// ── 시리즈 구성에 여러 작품을 차례로 더하기 ─────────────────────────────────
// 누르면 바로 "추가됨"으로 보이고(pending), 서버에는 누른 순서대로 하나씩 보낸다. 실패하면 그 작품만 되돌린다(failed).

export interface SeriesAdds {
  /** 보내는 중이거나 차례를 기다리는 작품의 번호(seriesKeyOf) */
  pending: ReadonlySet<string>;
  /** 더하지 못한 작품: 번호 → 제목과 까닭 */
  failed: ReadonlyMap<string, { title: string; error: string }>;
}

export const NO_ADDS: SeriesAdds = { pending: new Set(), failed: new Map() };

export class AddQueue {
  private state = NO_ADDS;
  private last: Promise<void> = Promise.resolve();

  constructor(
    private readonly add: (c: InfoCandidate) => Promise<void>,
    private readonly onChange: (state: SeriesAdds) => void,
  ) {}

  push(c: InfoCandidate): void {
    const key = seriesKeyOf(c);
    if (this.state.pending.has(key)) return;
    this.set(key, true, null);
    this.last = this.last.then(async () => {
      let failed: { title: string; error: string } | null = null;
      try {
        await this.add(c);
      } catch (e) {
        failed = { title: c.titleLocal ?? c.title, error: (e as Error).message };
      }
      this.set(key, false, failed);
    });
  }

  clearFailed(): void {
    this.state = { ...this.state, failed: new Map() };
    this.onChange(this.state);
  }

  private set(key: string, waiting: boolean, failure: { title: string; error: string } | null): void {
    const pending = new Set(this.state.pending);
    const failed = new Map(this.state.failed);
    if (waiting) pending.add(key);
    else pending.delete(key);
    if (failure) failed.set(key, failure);
    else failed.delete(key);
    this.state = { pending, failed };
    this.onChange(this.state);
  }
}
