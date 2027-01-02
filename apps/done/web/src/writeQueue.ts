// The in-memory per-item write queue behind every log write. One write in flight per item (FIFO), other items in
// parallel. Offline, signed-out and backoff ops stay in memory and are retried; a refused op is reported and dropped.
// The queue announces nothing: listeners (the home store) turn its reports into UI.

import type { LogOp, LogResponse, LogSender, PermanentCode, WriteResult } from "./writeClient";

export type NewOp = Omit<LogOp, "v" | "op_id" | "tapped_at">;

export type Outcome =
  | { kind: "settled"; response: LogResponse; firstAttempt: boolean }
  | { kind: "queued" }
  | { kind: "parked"; status: number; code: PermanentCode }
  | { kind: "dropped" };

export type UndoResult = "cancelled" | "enqueued" | "nothing";

export type ItemQueueState = {
  pending: LogOp[];
  waiting: number;
  syncing: number;
  needsRefresh: boolean;
};

export type Delivery = { opId: string; itemId: number; response: LogResponse; firstAttempt: boolean };
export type Refusal = { opId: string; itemId: number; status: number; code: PermanentCode };

export interface QueueListener {
  itemChanged(itemId: number, state: ItemQueueState): void;
  delivered(d: Delivery): void;
  refused(r: Refusal): void;
}

export type Unsubscribe = () => void;

export type TimerHandle = number;

export interface WriteTimers {
  set(fn: () => void, ms: number): TimerHandle;
  clear(handle: TimerHandle): void;
}

export interface WriteQueueDeps {
  sender: LogSender;
  clock: { now(): Date };
  ids: { next(): string };
  timers: WriteTimers;
  connectivity: { online(): boolean };
  session: { paused(started: boolean): void };
}

export const systemTimers: WriteTimers = {
  set: (fn, ms) => window.setTimeout(fn, ms),
  clear: (handle) => window.clearTimeout(handle),
};
export const systemClock = { now: (): Date => new Date() };
export const uuidIds = { next: (): string => crypto.randomUUID() };
export const navigatorConnectivity = { online: (): boolean => navigator.onLine };

const RETRY_AFTER_CAP_S = 300;
const BACKOFF_FIRST_MS = 1000;
const BACKOFF_CAP_MS = 60000;

type Entry = {
  op: LogOp;
  outcome: (o: Outcome) => void;
  resolved: boolean;
  queued: boolean; // the outcome resolved "queued"
  attempts: number;
  transients: number; // attempts that ended transient: the server may hold the op
  inflight: boolean;
  dead: boolean;
  undoWaiters: Array<(r: UndoResult) => void>;
};

type Settled = { itemId: number; kind: LogOp["kind"]; day: string; appliedDelta: number };

class ItemRec {
  constructor(readonly id: number) {}
  entries: Entry[] = [];
  needsRefresh = false;
  backoff: TimerHandle | null = null;
}

const EMPTY_STATE: ItemQueueState = { pending: [], waiting: 0, syncing: 0, needsRefresh: false };

export function backoffDelayMs(transients: number, retryAfter: number | null): number {
  if (retryAfter !== null) {
    return Math.max(0, Math.min(retryAfter, RETRY_AFTER_CAP_S)) * 1000;
  }
  return Math.min(BACKOFF_FIRST_MS * 2 ** Math.max(0, transients - 1), BACKOFF_CAP_MS);
}

export class WriteQueue {
  private readonly items = new Map<number, ItemRec>();
  private readonly live = new Map<string, Entry>();
  private readonly settled = new Map<string, Settled>();
  private listeners = new Set<QueueListener>();
  private paused = false;

  constructor(private readonly deps: WriteQueueDeps) {}

  subscribe(listener: QueueListener): Unsubscribe {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  enqueue(newOp: NewOp): { opId: string; outcome: Promise<Outcome> } {
    const op: LogOp = {
      ...newOp,
      v: 1,
      op_id: this.deps.ids.next(),
      tapped_at: this.deps.clock.now().toISOString(),
    };
    let outcome: (o: Outcome) => void = () => undefined;
    const promise = new Promise<Outcome>((resolve) => {
      outcome = resolve;
    });
    const entry: Entry = {
      op,
      outcome,
      resolved: false,
      queued: false,
      attempts: 0,
      transients: 0,
      inflight: false,
      dead: false,
      undoWaiters: [],
    };
    const item = this.itemFor(op.item_id);
    item.entries.push(entry);
    this.live.set(op.op_id, entry);
    this.advance(item, true);
    return { opId: op.op_id, outcome: promise };
  }

  cancel(opId: string): boolean {
    const entry = this.live.get(opId);
    if (entry === undefined || this.isSent(entry)) {
      return false;
    }
    const item = this.items.get(entry.op.item_id);
    if (item === undefined) {
      return false;
    }
    this.removeEntry(item, entry);
    this.settle(entry, { kind: "dropped" });
    this.advance(item, true);
    return true;
  }

  undo(opId: string): Promise<UndoResult> {
    const entry = this.live.get(opId);
    if (entry !== undefined) {
      if (!this.isSent(entry)) {
        this.cancel(opId);
        return Promise.resolve("cancelled");
      }
      return new Promise<UndoResult>((resolve) => {
        entry.undoWaiters.push(resolve);
      });
    }
    return Promise.resolve(this.undoSettled(opId));
  }

  discardItem(itemId: number): void {
    const item = this.items.get(itemId);
    if (item !== undefined) {
      this.clearBackoff(item);
      for (const entry of item.entries) {
        this.kill(entry, { kind: "parked", status: 404, code: "not_found" });
      }
      this.items.delete(itemId);
    }
    for (const [opId, rec] of this.settled) {
      if (rec.itemId === itemId) {
        this.settled.delete(opId);
      }
    }
    this.fire(itemId, EMPTY_STATE);
  }

  refreshed(itemId: number): void {
    const item = this.items.get(itemId);
    if (item === undefined || !item.needsRefresh) {
      return;
    }
    item.needsRefresh = false;
    this.notify(item);
  }

  pause(): void {
    this.paused = true;
  }

  resume(): void {
    this.paused = false;
    this.retryAll();
  }

  kick(): void {
    if (this.paused) {
      return;
    }
    this.retryAll();
  }

  reset(): void {
    for (const item of this.items.values()) {
      this.clearBackoff(item);
      for (const entry of item.entries) {
        this.kill(entry, { kind: "dropped" });
      }
    }
    this.items.clear();
    this.live.clear();
    this.settled.clear();
    this.paused = false;
  }

  dispose(): void {
    for (const item of this.items.values()) {
      this.clearBackoff(item);
    }
    this.listeners = new Set();
  }

  private itemFor(itemId: number): ItemRec {
    let item = this.items.get(itemId);
    if (item === undefined) {
      item = new ItemRec(itemId);
      this.items.set(itemId, item);
    }
    return item;
  }

  private isSent(entry: Entry): boolean {
    return entry.inflight || entry.transients > 0;
  }

  private isFirstAttempt(entry: Entry): boolean {
    return entry.attempts === 1 && !entry.queued;
  }

  private isBlocked(item: ItemRec): boolean {
    return this.paused || !this.deps.connectivity.online() || item.backoff !== null;
  }

  private clearBackoff(item: ItemRec): void {
    if (item.backoff !== null) {
      this.deps.timers.clear(item.backoff);
      item.backoff = null;
    }
  }

  private settle(entry: Entry, outcome: Outcome): void {
    if (entry.resolved) {
      return;
    }
    entry.resolved = true;
    entry.queued = outcome.kind === "queued";
    entry.outcome(outcome);
  }

  // Removes an entry for good (reset, discardItem): its late response is ignored, its waiters hear "nothing".
  private kill(entry: Entry, outcome: Outcome): void {
    entry.dead = true;
    this.live.delete(entry.op.op_id);
    this.settle(entry, outcome);
    this.flushWaiters(entry, "nothing");
  }

  // Hands every undo waiter a result; a function result is asked once per waiter.
  private flushWaiters(entry: Entry, result: UndoResult | (() => UndoResult)): void {
    const waiters = entry.undoWaiters;
    entry.undoWaiters = [];
    for (const w of waiters) {
      w(typeof result === "function" ? result() : result);
    }
  }

  private removeEntry(item: ItemRec, entry: Entry): void {
    const i = item.entries.indexOf(entry);
    if (i >= 0) {
      item.entries.splice(i, 1);
    }
    this.live.delete(entry.op.op_id);
  }

  // Every unresolved op that is not in flight and cannot be sent now resolves "queued".
  private markQueued(item: ItemRec): void {
    for (const entry of item.entries) {
      if (!entry.inflight) {
        this.settle(entry, { kind: "queued" });
      }
    }
  }

  // Starts the head's send when it is ready, in the same synchronous turn, before the single itemChanged that
  // reports both the previous op's removal and the new send.
  private advance(item: ItemRec, changed: boolean): void {
    const head = item.entries[0];
    let send: Entry | null = null;
    if (this.isBlocked(item)) {
      this.markQueued(item);
    } else if (head !== undefined && !head.inflight) {
      head.inflight = true;
      head.attempts += 1;
      send = head;
    }
    if (changed || send !== null) {
      this.notify(item);
    }
    if (send !== null && !send.dead) {
      this.dispatch(send);
    }
  }

  private dispatch(entry: Entry): void {
    const failed = (): void => this.onResult(entry, { kind: "transient", status: null, code: null, retryAfter: null });
    let sending: Promise<WriteResult>;
    try {
      sending = this.deps.sender.send(entry.op);
    } catch {
      sending = Promise.reject(new Error("send threw"));
    }
    void sending.then((r) => this.onResult(entry, r), failed);
  }

  private retryAll(): void {
    for (const item of [...this.items.values()]) {
      // Offline the backoff timer stays: it is the op's only retry besides the next kick.
      if (this.deps.connectivity.online()) {
        this.clearBackoff(item);
      }
      this.advance(item, false);
    }
  }

  private onResult(entry: Entry, r: WriteResult): void {
    if (entry.dead) {
      return;
    }
    const item = this.items.get(entry.op.item_id);
    if (item === undefined) {
      return;
    }
    entry.inflight = false;
    if (r.kind === "ok") {
      this.onOk(item, entry, r.body);
    } else if (r.kind === "pause") {
      this.onPause(item, entry);
    } else if (r.kind === "transient") {
      this.onTransient(item, entry, r.retryAfter);
    } else {
      this.onPermanent(item, entry, r.status, r.code);
    }
  }

  private onOk(item: ItemRec, entry: Entry, body: LogResponse): void {
    const firstAttempt = this.isFirstAttempt(entry);
    const itemId = entry.op.item_id;
    const opId = entry.op.op_id;
    this.emit((l) => l.delivered({ opId, itemId, response: body, firstAttempt }));
    if (entry.dead) {
      return;
    }
    if (body.replayed) {
      item.needsRefresh = true;
    }
    this.settled.set(opId, { itemId, kind: entry.op.kind, day: entry.op.day, appliedDelta: body.applied_delta });
    this.settle(entry, { kind: "settled", response: body, firstAttempt });
    this.removeEntry(item, entry);
    this.flushWaiters(entry, () => this.undoSettled(opId));
    this.advance(item, true);
  }

  private onPause(item: ItemRec, entry: Entry): void {
    const started = this.isFirstAttempt(entry);
    this.paused = true;
    this.deps.session.paused(started);
    if (entry.dead) {
      return;
    }
    this.advance(item, true);
  }

  private onTransient(item: ItemRec, entry: Entry, retryAfter: number | null): void {
    entry.transients += 1;
    const delay = backoffDelayMs(entry.transients, retryAfter);
    item.backoff = this.deps.timers.set(() => {
      item.backoff = null;
      this.advance(item, false);
    }, delay);
    this.advance(item, true);
  }

  private onPermanent(item: ItemRec, entry: Entry, status: number, code: PermanentCode): void {
    const itemId = entry.op.item_id;
    const opId = entry.op.op_id;
    this.emit((l) => l.refused({ opId, itemId, status, code }));
    if (entry.dead) {
      return;
    }
    item.needsRefresh = true;
    this.settle(entry, { kind: "parked", status, code });
    this.removeEntry(item, entry);
    this.flushWaiters(entry, "nothing");
    this.advance(item, true);
  }

  // Enqueues the inverse of a settled op from its applied_delta; a once item flips, a counts item subtracts.
  private undoSettled(opId: string): UndoResult {
    const rec = this.settled.get(opId);
    if (rec === undefined || rec.appliedDelta === 0) {
      return "nothing";
    }
    const base = { item_id: rec.itemId, day: rec.day };
    if (rec.kind === "delta" || rec.kind === "set_count") {
      this.settled.delete(opId);
      this.enqueue({ ...base, kind: "delta", delta: -rec.appliedDelta });
      return "enqueued";
    }
    if (rec.kind === "add" || rec.kind === "remove") {
      this.settled.delete(opId);
      this.enqueue({ ...base, kind: rec.appliedDelta > 0 ? "remove" : "add" });
      return "enqueued";
    }
    return "nothing";
  }

  private stateOf(item: ItemRec): ItemQueueState {
    const syncing = item.entries.filter((e) => e.inflight).length;
    return {
      pending: item.entries.map((e) => e.op),
      waiting: item.entries.length - syncing,
      syncing,
      needsRefresh: item.needsRefresh,
    };
  }

  private notify(item: ItemRec): void {
    this.fire(item.id, this.stateOf(item));
  }

  private fire(itemId: number, state: ItemQueueState): void {
    this.emit((l) => l.itemChanged(itemId, state));
  }

  private emit(call: (l: QueueListener) => void): void {
    for (const l of [...this.listeners]) {
      call(l);
    }
  }
}
