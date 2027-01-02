// HoldTracker: the press-and-hold rules for one tile, with no DOM and no React. A hold starts on a primary-button
// pointerdown of the primary pointer, fills for HOLD_MS, and logs only when the pointer is released after the fill.
// Every other ending cancels it. In hold mode a click with detail > 0 (the click that follows a pointer sequence, or a
// bare mouse click) never logs; a click with detail 0 (keyboard, synthetic) always does, unless a completed hold already
// logged for the same sequence. Unverified assumption: keyboard and screen-reader activation click with detail 0.
import type { TimerHandle, WriteTimers } from "./writeQueue";

export const HOLD_MS = 650;
export const HOLD_MOVE_PX = 10;

export type HoldMode = "tap" | "hold";

export interface HoldSink {
  progress(started: boolean, x: number, y: number): void;
  complete(): void;
  cancelled(early: boolean): void;
}

export interface HoldDeps {
  timers: WriteTimers;
  clock: { now(): Date };
  sink: HoldSink;
}

export type HoldPointer = { button: number; isPrimary: boolean; clientX: number; clientY: number };

export class HoldTracker {
  private mode: HoldMode;
  private active = false;
  private filled = false;
  private logged = false;
  private startX = 0;
  private startY = 0;
  private startedAt = 0;
  private timer: TimerHandle | null = null;

  constructor(
    private readonly deps: HoldDeps,
    mode: HoldMode,
  ) {
    this.mode = mode;
  }

  setMode(mode: HoldMode): void {
    if (mode === this.mode) {
      return;
    }
    this.mode = mode;
    this.cancel(false);
  }

  // keyDown expires the swallow state of an earlier pointer sequence.
  keyDown(): void {
    this.logged = false;
  }

  pointerDown(p: HoldPointer): void {
    this.logged = false;
    if (this.mode !== "hold" || this.active || p.button !== 0 || !p.isPrimary) {
      return;
    }
    this.active = true;
    this.filled = false;
    this.startX = p.clientX;
    this.startY = p.clientY;
    this.startedAt = this.deps.clock.now().getTime();
    this.timer = this.deps.timers.set(() => {
      this.timer = null;
      this.filled = true;
    }, HOLD_MS);
    this.deps.sink.progress(true, p.clientX, p.clientY);
  }

  pointerMove(x: number, y: number): void {
    if (this.active && Math.hypot(x - this.startX, y - this.startY) > HOLD_MOVE_PX) {
      this.cancel(false);
    }
  }

  pointerUp(): void {
    if (!this.active) {
      return;
    }
    const full = this.filled || this.deps.clock.now().getTime() - this.startedAt >= HOLD_MS;
    if (!full) {
      this.cancel(true);
      return;
    }
    this.end();
    this.logged = true;
    this.deps.sink.complete();
  }

  pointerCancel(): void {
    this.cancel(false);
  }

  pointerLeave(): void {
    this.cancel(false);
  }

  scroll(): void {
    this.cancel(false);
  }

  dispose(): void {
    this.cancel(false);
  }

  // click reports whether the click should activate the tile.
  click(detail: number): boolean {
    if (this.mode !== "hold") {
      return true;
    }
    if (detail > 0) {
      return false;
    }
    if (this.logged) {
      this.logged = false;
      return false;
    }
    return true;
  }

  private end(): void {
    this.active = false;
    this.filled = false;
    if (this.timer !== null) {
      this.deps.timers.clear(this.timer);
      this.timer = null;
    }
    this.deps.sink.progress(false, 0, 0);
  }

  private cancel(early: boolean): void {
    if (!this.active) {
      return;
    }
    this.end();
    this.deps.sink.cancelled(early);
  }
}
