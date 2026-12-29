// ── 사이드바에서 끌어서 모듈 순서 바꾸기 ───────────────────────────
// 화면(SidebarModuleList)과 떼어 둔 두 가지: 언제 끌기로 볼지(ReorderGesture)와 놓은 순서를 저장하는 차례(OrderSaver).

/** 마우스: 이만큼 움직여야 끌기. 그 전에 떼면 그냥 누른 것 */
export const DRAG_START_PX = 5;
/** 터치·펜: 이만큼 꾹 누른 뒤에만 끌기 */
export const LONG_PRESS_MS = 500;
/** 터치·펜: 꾹 누르는 동안 이보다 더 움직이면 스크롤로 본다 */
export const TOUCH_SLOP_PX = 10;

export interface PointerInfo {
  pointerId: number;
  pointerType: string;
  clientX: number;
  clientY: number;
}

export interface ReorderHandlers {
  onStart: () => void;
  onMove: (x: number, y: number) => void;
  onDrop: (x: number, y: number) => void;
  /** 끌던 것을 그만둠 (Esc, 브라우저가 터치를 가져감) — 순서는 그대로 */
  onCancel: () => void;
}

type Phase = "idle" | "pressed" | "dragging" | "cancelled";

export class ReorderGesture {
  private phase: Phase = "idle";
  private start: PointerInfo | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly handlers: ReorderHandlers) {}

  get dragging(): boolean {
    return this.phase === "dragging";
  }

  /** 누르고 있는 손가락·마우스가 있는지 (끌기 전 포함) */
  get active(): boolean {
    return this.phase !== "idle";
  }

  press(p: PointerInfo): boolean {
    if (this.phase !== "idle") return false;
    this.phase = "pressed";
    this.start = p;
    if (p.pointerType !== "mouse") this.timer = setTimeout(() => this.begin(p.clientX, p.clientY), LONG_PRESS_MS);
    return true;
  }

  move(p: PointerInfo): void {
    if (!this.start || p.pointerId !== this.start.pointerId) return;
    if (this.phase === "pressed") {
      const moved = Math.hypot(p.clientX - this.start.clientX, p.clientY - this.start.clientY);
      if (this.start.pointerType === "mouse") {
        if (moved >= DRAG_START_PX) this.begin(p.clientX, p.clientY);
      } else if (moved > TOUCH_SLOP_PX) {
        this.reset();
      }
    } else if (this.phase === "dragging") {
      this.handlers.onMove(p.clientX, p.clientY);
    }
  }

  /** 뗌. 끌던 것이면 true — 이어서 오는 click(이동)을 무시해야 한다 */
  release(p: PointerInfo): boolean {
    if (!this.start || p.pointerId !== this.start.pointerId) return false;
    const { phase } = this;
    this.reset();
    if (phase === "dragging") this.handlers.onDrop(p.clientX, p.clientY);
    return phase === "dragging" || phase === "cancelled";
  }

  /** Esc: 아직 누르고 있으므로 뗄 때까지 기다린다 (떼면서 이동하지 않게) */
  abort(): void {
    if (this.phase !== "dragging") return;
    this.phase = "cancelled";
    this.handlers.onCancel();
  }

  /** 브라우저가 터치를 가져감(스크롤)·창을 벗어남·화면이 사라짐 */
  cancel(): void {
    const wasDragging = this.phase === "dragging";
    this.reset();
    if (wasDragging) this.handlers.onCancel();
  }

  private begin(x: number, y: number): void {
    this.clearTimer();
    this.phase = "dragging";
    this.handlers.onStart();
    this.handlers.onMove(x, y);
  }

  private reset(): void {
    this.clearTimer();
    this.phase = "idle";
    this.start = null;
  }

  private clearTimer(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }
}

/** 놓일 틈: 0 = 맨 위, rows.length = 맨 아래 (줄의 가운데를 넘으면 그 아래 틈) */
export function dropGap(rows: readonly { top: number; bottom: number }[], y: number): number {
  return rows.filter((r) => (r.top + r.bottom) / 2 < y).length;
}

/** 틈 번호 → 옮긴 뒤의 자리. 제자리(바로 위·아래 틈)면 from 그대로 */
export function gapToIndex(from: number, gap: number): number {
  return gap > from ? gap - 1 : gap;
}

export interface OrderSaverHandlers<T> {
  save: (order: string[]) => Promise<T>;
  onSaved: (result: T) => void;
  /** 저장하지 못함 — 마지막으로 저장된 순서로 되돌린다 */
  onFailed: (savedOrder: string[]) => void;
}

/**
 * 놓는 즉시 저장. 저장하는 동안 또 바꾸면 끝난 뒤 마지막 것만 이어서 보낸다
 * (요청이 엇갈려 예전 순서가 나중에 저장되지 않게).
 */
export class OrderSaver<T> {
  private saved: string[] = [];
  private next: string[] | null = null;
  private running = false;

  constructor(private readonly handlers: OrderSaverHandlers<T>) {}

  get busy(): boolean {
    return this.running;
  }

  /** 서버에서 받은 순서 */
  setSaved(order: string[]): void {
    this.saved = order;
  }

  async push(order: string[]): Promise<void> {
    this.next = order;
    if (this.running) return;
    this.running = true;
    let finish = () => {};
    while (this.next) {
      const sending: string[] = this.next;
      this.next = null;
      try {
        const result = await this.handlers.save(sending);
        this.saved = sending;
        finish = () => this.handlers.onSaved(result);
      } catch {
        finish = () => this.handlers.onFailed(this.saved);
      }
    }
    this.running = false;
    finish();
  }
}
