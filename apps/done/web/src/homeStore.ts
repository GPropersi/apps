// The App-held owner of the home grid's data: the last /api/home answer, the refresh triggers (return to the app, the
// day boundary, a settings change, a refused write), the per-item failure texts and the overlay of pending writes. It
// listens to the write queue and turns its reports into state; it never sends a write itself.
import { getHome } from "./api";
import type { CallResult, Home, HomeItem, Settings } from "./api";
import type { Announcing } from "./announcer";
import { logicalDay, nextDayBoundary } from "./days";
import type { WeekStartDay } from "./days";
import { applyOp, applyResponse, displayed, rollDay } from "./homeModel";
import type { Delivery, ItemQueueState, QueueListener, Refusal, TimerHandle, Unsubscribe, WriteQueue, WriteTimers } from "./writeQueue";
import type { PermanentCode } from "./writeClient";

export type LoadReason = "mount" | "signin" | "retry" | "return" | "boundary" | "queue" | "settings";

export interface HomeLoader {
  load(): Promise<CallResult<Home>>;
}

export interface HomeSettingsPort {
  // Hands the home response's settings to the settings store (it keeps a pending pick).
  applyLoad(data: Settings): void;
  confirmed(): Settings | null;
  saveCount(): number;
}

export interface HomeSession {
  reportSession(started: boolean): void;
  reportLoadOk(): void;
  // True while App's sign-in prompt is open.
  signedOut(): boolean;
}

export interface HomeDeps {
  loader: HomeLoader;
  settings: HomeSettingsPort;
  clock: { now(): Date };
  timers: WriteTimers;
  session: HomeSession;
  viewer: { email(): string | null };
  announcer: Announcing;
  queue: WriteQueue;
  emit: () => void;
}

export const systemHomeLoader: HomeLoader = { load: () => getHome() };

export type HomeView = {
  // The confirmed items with every pending write overlaid; null until a load was applied.
  items: HomeItem[] | null;
  today: string | null;
  failed: boolean;
  // Bumps when a failed load should pull the alert into view (a first load or Try again).
  alertScroll: number;
  // One failure text per item.
  failures: Record<number, string>;
  refresh: (reason: LoadReason) => void;
  retry: () => void;
  clearFailure: (itemId: number) => void;
  tapDay: (itemId: number) => string | null;
  open: () => void;
  close: () => void;
};

const BOUNDARY_RETRY_MS = 30_000;
const GENERIC_REASON = "Something went wrong. Try again.";
const REASONS: Partial<Record<PermanentCode, string>> = {
  op_expired: "That change is too old to save.",
  future_day: "That day hasn't happened yet. Check your device's clock.",
  future_tapped_at: "That day hasn't happened yet. Check your device's clock.",
  not_found: "This item is no longer available.",
  cross_site: "Reload the page and try again.",
};
const CLEARING_REASONS: LoadReason[] = ["return", "mount", "boundary"];

type Failure = { text: string; seen: boolean; stamp: number };
type SettingsRecord = { zone: string; dayEndsAt: number; weekStart: string };

type LoadReq = {
  seq: number;
  reasons: Set<LoadReason>;
  // item id -> stamp of a failure that was on screen when the refresh was requested (first reading wins)
  seen: Map<number, number>;
  startActivity: number;
  startBusy: boolean;
  startSaves: number;
  startDay: string | null;
  hadHome: boolean;
  // items whose queue had drained with a refresh owed when this load started
  drained: number[];
};

type Waiting = { reasons: Set<LoadReason>; seen: Map<number, number> };

function mergeSeen(into: Map<number, number>, from: Map<number, number>): void {
  for (const [id, stamp] of from) {
    if (!into.has(id)) {
      into.set(id, stamp);
    }
  }
}

function isEmptyState(s: ItemQueueState): boolean {
  return s.pending.length === 0 && s.waiting === 0 && s.syncing === 0 && !s.needsRefresh;
}

export class HomeStore {
  private confirmed: Home | null = null;
  private failed = false;
  private alertScroll = 0;
  private failures = new Map<number, Failure>();
  private stampCounter = 0;
  private qstate = new Map<number, ItemQueueState>();
  private seq = 0;
  private inflight: LoadReq | null = null;
  private waiting: Waiting | null = null;
  // Counts every queue change that involves a send (started or ended): a load that saw one while it ran is stale.
  private activity = 0;
  private triggered = new Set<number>();
  private appliedDay: string | null = null;
  private record: SettingsRecord | null = null;
  private boundaryTimer: TimerHandle | null = null;
  private retryTimer: TimerHandle | null = null;
  private retryDay: string | null = null;
  private isOpen = false;
  private unsubscribe: Unsubscribe | null = null;

  constructor(private readonly deps: HomeDeps) {}

  private readonly listener: QueueListener = {
    itemChanged: (itemId, state) => this.onItemChanged(itemId, state),
    delivered: (d) => this.onDelivered(d),
    refused: (r) => this.onRefused(r),
  };

  private readonly onVisibility = (): void => {
    if (document.visibilityState === "visible") {
      this.refresh("return");
      if (this.isOpen) {
        this.markSeen();
      }
    }
  };

  private readonly onFocus = (): void => {
    this.refresh("return");
  };

  start(): void {
    if (this.unsubscribe !== null) {
      return;
    }
    this.unsubscribe = this.deps.queue.subscribe(this.listener);
    document.addEventListener("visibilitychange", this.onVisibility);
    window.addEventListener("focus", this.onFocus);
    this.scheduleBoundary();
  }

  dispose(): void {
    if (this.unsubscribe !== null) {
      this.unsubscribe();
      this.unsubscribe = null;
    }
    document.removeEventListener("visibilitychange", this.onVisibility);
    window.removeEventListener("focus", this.onFocus);
    this.clearTimers();
    this.retryDay = null;
  }

  private clearTimers(): void {
    if (this.boundaryTimer !== null) {
      this.deps.timers.clear(this.boundaryTimer);
      this.boundaryTimer = null;
    }
    if (this.retryTimer !== null) {
      this.deps.timers.clear(this.retryTimer);
      this.retryTimer = null;
    }
  }

  // A different account signed in: nothing held survives, and a load still in flight is never applied.
  reset(): void {
    this.seq += 1;
    this.inflight = null;
    this.waiting = null;
    this.confirmed = null;
    this.failed = false;
    this.failures.clear();
    this.qstate.clear();
    this.triggered.clear();
    this.activity = 0;
    this.appliedDay = null;
    this.record = null;
    this.retryDay = null;
    this.clearTimers();
    this.deps.queue.reset();
    this.deps.emit();
  }

  open(): void {
    this.isOpen = true;
    queueMicrotask(() => {
      if (this.isOpen) {
        this.markSeen();
      }
    });
  }

  close(): void {
    this.isOpen = false;
  }

  private markSeen(): void {
    if (document.visibilityState !== "visible") {
      return;
    }
    for (const f of this.failures.values()) {
      f.seen = true;
    }
  }

  retry(): void {
    this.refresh("retry");
  }

  refresh(reason: LoadReason): void {
    if (this.deps.session.signedOut()) {
      if (reason === "retry") {
        this.deps.session.reportSession(true);
      }
      return;
    }
    const seen = this.readSeen();
    if (reason === "return") {
      if (this.inflight !== null) {
        // The load already on its way serves this return too: it clears what was on screen and keeps the first reading.
        this.inflight.reasons.add(reason);
        mergeSeen(this.inflight.seen, seen);
        return;
      }
      if (this.waiting !== null) {
        this.waiting.reasons.add(reason);
        mergeSeen(this.waiting.seen, seen);
        return;
      }
    }
    this.startLoad(new Set<LoadReason>([reason]), seen);
  }

  private readSeen(): Map<number, number> {
    const out = new Map<number, number>();
    for (const [id, f] of this.failures) {
      if (f.seen) {
        out.set(id, f.stamp);
      }
    }
    return out;
  }

  private anySyncing(): boolean {
    for (const s of this.qstate.values()) {
      if (s.syncing > 0) {
        return true;
      }
    }
    return false;
  }

  private drainedItems(): number[] {
    const out: number[] = [];
    for (const [id, s] of this.qstate) {
      if (s.needsRefresh && s.waiting === 0 && s.syncing === 0) {
        out.push(id);
      }
    }
    return out;
  }

  private startLoad(reasons: Set<LoadReason>, seen: Map<number, number>): void {
    if (this.waiting !== null) {
      for (const r of this.waiting.reasons) {
        reasons.add(r);
      }
      mergeSeen(seen, this.waiting.seen);
      this.waiting = null;
    }
    // A load this one supersedes hands over its reasons (a retry still pulls focus, a return still clears).
    if (this.inflight !== null) {
      for (const r of this.inflight.reasons) {
        reasons.add(r);
      }
      mergeSeen(seen, this.inflight.seen);
    }
    this.seq += 1;
    const req: LoadReq = {
      seq: this.seq,
      reasons,
      seen,
      startActivity: this.activity,
      startBusy: this.anySyncing(),
      startSaves: this.deps.settings.saveCount(),
      startDay: this.deviceDay(),
      hadHome: this.confirmed !== null,
      drained: this.drainedItems(),
    };
    this.inflight = req;
    this.deps.emit();
    void this.deps.loader.load().then((res) => this.onLoad(req, res));
  }

  private onLoad(req: LoadReq, res: CallResult<Home>): void {
    if (req.seq !== this.seq) {
      return;
    }
    this.inflight = null;
    if (res.kind === "session") {
      this.deps.session.reportSession(req.reasons.has("retry"));
      this.deps.emit();
      return;
    }
    if (this.deps.session.signedOut()) {
      this.deps.emit();
      return;
    }
    if (res.kind !== "ok") {
      this.failed = true;
      if (!req.hadHome || req.reasons.has("retry")) {
        this.alertScroll += 1;
      }
      this.deps.emit();
      return;
    }
    if (this.overlapped(req)) {
      this.waiting = { reasons: req.reasons, seen: req.seen };
      this.reissueIfIdle();
      this.deps.emit();
      return;
    }
    this.apply(req, res.data);
  }

  private overlapped(req: LoadReq): boolean {
    return req.startBusy || this.activity !== req.startActivity || this.deps.settings.saveCount() !== req.startSaves;
  }

  private reissueIfIdle(): void {
    if (this.waiting === null || this.inflight !== null || this.anySyncing() || this.deps.session.signedOut()) {
      return;
    }
    const w = this.waiting;
    this.waiting = null;
    this.startLoad(w.reasons, w.seen);
  }

  private apply(req: LoadReq, data: Home): void {
    this.confirmed = data;
    this.deps.settings.applyLoad(data.settings);
    this.record = this.readRecord();
    this.appliedDay = req.startDay ?? this.deviceDay();
    this.failed = false;
    const present = new Set(data.items.filter((i) => !i.archived).map((i) => i.id));
    for (const id of [...this.failures.keys()]) {
      if (!present.has(id)) {
        this.failures.delete(id);
      }
    }
    if (CLEARING_REASONS.some((r) => req.reasons.has(r))) {
      for (const [id, stamp] of req.seen) {
        if (this.failures.get(id)?.stamp === stamp) {
          this.failures.delete(id);
        }
      }
    }
    for (const id of req.drained) {
      this.triggered.delete(id);
      this.deps.queue.refreshed(id);
    }
    this.scheduleBoundary();
    this.scheduleBoundaryRetry(req);
    this.deps.session.reportLoadOk();
    this.deps.emit();
  }

  // ---- queue reports ----

  private onItemChanged(itemId: number, state: ItemQueueState): void {
    const prev = this.qstate.get(itemId);
    if ((prev?.syncing ?? 0) > 0 || state.syncing > 0) {
      this.activity += 1;
    }
    if (isEmptyState(state)) {
      this.qstate.delete(itemId);
    } else {
      this.qstate.set(itemId, state);
    }
    if (state.needsRefresh) {
      if (state.waiting === 0 && state.syncing === 0 && !this.triggered.has(itemId)) {
        this.triggered.add(itemId);
        this.refresh("queue");
      }
    } else {
      this.triggered.delete(itemId);
    }
    this.reissueIfIdle();
    this.deps.emit();
  }

  private onDelivered(d: Delivery): void {
    const c = this.confirmed;
    const viewer = this.deps.viewer.email();
    const item = c?.items.find((i) => i.id === d.itemId);
    if (c === null || viewer === null || item === undefined) {
      // A settled write that cannot be folded in must be replaced by a load, or the tile would revert.
      this.refresh("queue");
      return;
    }
    let next = item;
    if (d.response.replayed) {
      const op = this.qstate.get(d.itemId)?.pending.find((p) => p.op_id === d.opId);
      if (op !== undefined) {
        next = applyOp(item, op, viewer, c.today);
      }
    } else {
      next = applyResponse(item, d.response, viewer, c.today);
    }
    this.confirmed = { ...c, items: c.items.map((i) => (i.id === d.itemId ? next : i)) };
    if (!d.response.replayed && d.response.day !== c.today) {
      this.refresh("queue");
    }
  }

  private onRefused(r: Refusal): void {
    this.fail(r.itemId, REASONS[r.code] ?? GENERIC_REASON);
  }

  private fail(itemId: number, reason: string): void {
    const text = `Couldn't save. ${reason}`;
    const name = this.confirmed?.items.find((i) => i.id === itemId)?.name;
    this.deps.announcer.announce(name === undefined ? text : `Couldn't save ${name}. ${reason}`, "assertive");
    this.stampCounter += 1;
    this.failures.set(itemId, {
      text,
      seen: this.isOpen && document.visibilityState === "visible",
      stamp: this.stampCounter,
    });
    this.deps.emit();
  }

  clearFailure(itemId: number): void {
    if (this.failures.delete(itemId)) {
      this.deps.emit();
    }
  }

  // ---- days ----

  private readRecord(): SettingsRecord | null {
    const s = this.deps.settings.confirmed();
    return s === null ? null : { zone: s.time_zone, dayEndsAt: s.day_ends_at, weekStart: s.week_start };
  }

  // The device's logical day from the confirmed settings; throws when there are none or the zone is rejected.
  private dayOrThrow(): string {
    const s = this.deps.settings.confirmed();
    if (s === null) {
      throw new Error("no settings");
    }
    return logicalDay(this.deps.clock.now(), s.time_zone, s.day_ends_at);
  }

  private deviceDay(): string | null {
    try {
      return this.dayOrThrow();
    } catch {
      return null;
    }
  }

  private rollTo(day: string): void {
    const c = this.confirmed;
    if (c === null) {
      return;
    }
    const start = (this.deps.settings.confirmed()?.week_start ?? "monday") as WeekStartDay;
    this.confirmed = { ...c, today: day, items: c.items.map((i) => rollDay(i, day, start)) };
  }

  // Shows the new day locally once the device day passed both the held day and the day the applied load started on.
  private rollIfAdvanced(): boolean {
    const c = this.confirmed;
    const day = this.deviceDay();
    if (c === null || day === null) {
      return false;
    }
    if (day > c.today && (this.appliedDay === null || day > this.appliedDay)) {
      this.rollTo(day);
      return true;
    }
    return false;
  }

  tapDay(itemId: number): string | null {
    this.failures.delete(itemId);
    let day: string;
    try {
      day = this.dayOrThrow();
    } catch {
      this.fail(itemId, GENERIC_REASON);
      return null;
    }
    const c = this.confirmed;
    if (c !== null) {
      if (day > c.today) {
        this.rollTo(day);
      }
      if (day !== c.today) {
        this.refresh("queue");
      }
    }
    this.deps.emit();
    return day;
  }

  private scheduleBoundary(): void {
    if (this.boundaryTimer !== null) {
      this.deps.timers.clear(this.boundaryTimer);
      this.boundaryTimer = null;
    }
    const s = this.deps.settings.confirmed();
    if (s === null || this.confirmed === null) {
      return;
    }
    try {
      const now = this.deps.clock.now();
      const at = nextDayBoundary(now, s.time_zone, s.day_ends_at);
      this.boundaryTimer = this.deps.timers.set(() => this.onBoundary(), Math.max(0, at.getTime() - now.getTime()));
    } catch {
      // a zone the runtime rejects: no timer
    }
  }

  private onBoundary(): void {
    this.boundaryTimer = null;
    this.rollIfAdvanced();
    this.refresh("boundary");
    this.scheduleBoundary();
    this.deps.emit();
  }

  // A boundary load that still answers the old day (a device clock ahead of the server) gets one more try, never a loop.
  private scheduleBoundaryRetry(req: LoadReq): void {
    const c = this.confirmed;
    const day = this.deviceDay();
    if (!req.reasons.has("boundary") || c === null || day === null || c.today >= day || this.retryDay === day) {
      return;
    }
    this.retryDay = day;
    if (this.retryTimer !== null) {
      this.deps.timers.clear(this.retryTimer);
    }
    this.retryTimer = this.deps.timers.set(() => {
      this.retryTimer = null;
      this.refresh("boundary");
    }, BOUNDARY_RETRY_MS);
  }

  // App calls this when the confirmed zone, day end or week start changed.
  settingsChanged(): void {
    if (this.confirmed === null || this.record === null) {
      return;
    }
    const cur = this.readRecord();
    if (cur === null) {
      return;
    }
    const r = this.record;
    if (cur.zone === r.zone && cur.dayEndsAt === r.dayEndsAt && cur.weekStart === r.weekStart) {
      return;
    }
    this.record = cur;
    this.scheduleBoundary();
    this.refresh("settings");
  }

  view(viewer: string | null): HomeView {
    this.rollIfAdvanced();
    const c = this.confirmed;
    const items =
      c === null ? null : c.items.map((i) => (viewer === null ? i : displayed(i, this.qstate.get(i.id)?.pending ?? [], viewer, c.today)));
    const failures: Record<number, string> = {};
    for (const [id, f] of this.failures) {
      failures[id] = f.text;
    }
    return {
      items,
      today: c?.today ?? null,
      failed: this.failed,
      alertScroll: this.alertScroll,
      failures,
      refresh: (r) => this.refresh(r),
      retry: () => this.retry(),
      clearFailure: (id) => this.clearFailure(id),
      tapDay: (id) => this.tapDay(id),
      open: () => this.open(),
      close: () => this.close(),
    };
  }
}
