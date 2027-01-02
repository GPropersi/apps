import { describe, expect, it } from "vitest";
import type { LogOp, LogResponse, LogSender, WriteResult } from "./writeClient";
import { backoffDelayMs, WriteQueue } from "./writeQueue";
import type { NewOp, Outcome } from "./writeQueue";

type Call = { op: LogOp; answer: (r: WriteResult) => void };

class FakeSender implements LogSender {
  calls: Call[] = [];
  send(op: LogOp): Promise<WriteResult> {
    return new Promise<WriteResult>((resolve) => {
      this.calls.push({ op, answer: resolve });
    });
  }
  ids(): string[] {
    return this.calls.map((c) => c.op.op_id);
  }
}

class FakeTimers {
  private next = 1;
  private timers = new Map<number, { at: number; fn: () => void }>();
  private now = 0;
  set(fn: () => void, ms: number): number {
    const id = this.next++;
    this.timers.set(id, { at: this.now + ms, fn });
    return id;
  }
  clear(id: number): void {
    this.timers.delete(id);
  }
  get count(): number {
    return this.timers.size;
  }
  nextDelay(): number | null {
    const ats = [...this.timers.values()].map((t) => t.at - this.now);
    return ats.length === 0 ? null : Math.min(...ats);
  }
  advance(ms: number): void {
    this.now += ms;
    for (const [id, t] of [...this.timers]) {
      if (t.at <= this.now && this.timers.has(id)) {
        this.timers.delete(id);
        t.fn();
      }
    }
  }
}

const tick = async (): Promise<void> => {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve();
  }
};

function body(op: LogOp, over: Partial<LogResponse> = {}): LogResponse {
  return {
    v: 1,
    op_id: op.op_id,
    day: op.day,
    done: true,
    count: 1,
    applied_delta: 1,
    day_total: 1,
    note: null,
    week: null,
    goal_reached: false,
    target_reached: false,
    milestone_reached: null,
    replayed: false,
    ...over,
  };
}

const ok = (op: LogOp, over: Partial<LogResponse> = {}): WriteResult => ({ kind: "ok", status: 200, body: body(op, over) });
const transient = (retryAfter: number | null = null): WriteResult => ({ kind: "transient", status: 503, code: null, retryAfter });
const pauseRes: WriteResult = { kind: "pause", status: 401 };
const permanent = (code: "invalid" | "op_expired" = "invalid"): WriteResult => ({ kind: "permanent", status: 400, code, field: null });

const DAY = "2027-01-01";
const add = (item = 1): NewOp => ({ item_id: item, kind: "add", day: DAY });
const delta = (n: number, item = 1): NewOp => ({ item_id: item, kind: "delta", day: DAY, delta: n });

function make() {
  const sender = new FakeSender();
  const timers = new FakeTimers();
  const events: string[] = [];
  const paused: boolean[] = [];
  const state = { online: true, time: Date.parse("2027-01-01T10:00:00.000Z"), seq: 0 };
  const queue = new WriteQueue({
    sender,
    clock: { now: () => new Date(state.time) },
    ids: { next: () => `op${++state.seq}` },
    timers,
    connectivity: { online: () => state.online },
    session: { paused: (s) => paused.push(s) },
  });
  queue.subscribe({
    itemChanged: (id, s) => events.push(`c${id}:p${s.pending.length}w${s.waiting}s${s.syncing}${s.needsRefresh ? "R" : ""}`),
    delivered: (d) => events.push(`d:${d.opId}:${d.firstAttempt}`),
    refused: (r) => events.push(`r:${r.opId}:${r.code}`),
  });
  return { queue, sender, timers, events, paused, state };
}

function track(p: Promise<Outcome>): { get(): Outcome | null } {
  let v: Outcome | null = null;
  void p.then((o) => {
    v = o;
  });
  return { get: () => v };
}

describe("WriteQueue", () => {
  it("settles a lone op as a first attempt and stamps tapped_at from the clock at enqueue", async () => {
    const { queue, sender, state } = make();
    const a = queue.enqueue(add());
    const t = track(a.outcome);
    state.time += 5000;
    expect(sender.calls[0]?.op.tapped_at).toBe("2027-01-01T10:00:00.000Z");
    expect(sender.calls[0]?.op.v).toBe(1);
    sender.calls[0]?.answer(ok(sender.calls[0].op));
    await tick();
    const o = t.get();
    expect(o?.kind).toBe("settled");
    expect(o?.kind === "settled" && o.firstAttempt).toBe(true);
  });

  it("holds a second same-item op behind the in-flight one, then settles it as a first attempt", async () => {
    const { queue, sender } = make();
    queue.enqueue(add());
    const b = queue.enqueue(delta(1));
    const tb = track(b.outcome);
    expect(sender.calls.length).toBe(1);
    sender.calls[0]?.answer(ok(sender.calls[0].op));
    await tick();
    expect(sender.calls.length).toBe(2);
    expect(tb.get()).toBeNull();
    sender.calls[1]?.answer(ok(sender.calls[1].op));
    await tick();
    const o = tb.get();
    expect(o?.kind === "settled" && o.firstAttempt).toBe(true);
  });

  it("sends two items in parallel", () => {
    const { queue, sender } = make();
    queue.enqueue(add(1));
    queue.enqueue(add(2));
    expect(sender.calls.length).toBe(2);
  });

  it("queues an op while offline, fires itemChanged before enqueue returns, and sends on kick with firstAttempt false", async () => {
    const { queue, sender, state, events } = make();
    state.online = false;
    const a = queue.enqueue(add());
    const t = track(a.outcome);
    expect(events).toEqual(["c1:p1w1s0"]);
    await tick();
    expect(t.get()?.kind).toBe("queued");
    expect(sender.calls.length).toBe(0);
    state.online = true;
    queue.kick();
    expect(sender.calls.length).toBe(1);
    sender.calls[0]?.answer(ok(sender.calls[0].op));
    await tick();
    expect(events).toContain("d:op1:false");
    expect(t.get()?.kind).toBe("queued");
  });

  it("pauses on a 401, resends the identical op after resume, and reports started true only for a first send", async () => {
    const { queue, sender, paused } = make();
    const a = queue.enqueue(add());
    const t = track(a.outcome);
    const first = sender.calls[0]?.op;
    sender.calls[0]?.answer(pauseRes);
    await tick();
    expect(paused).toEqual([true]);
    expect(t.get()?.kind).toBe("queued");
    queue.kick();
    expect(sender.calls.length).toBe(1);
    queue.resume();
    expect(sender.calls.length).toBe(2);
    expect(sender.calls[1]?.op).toEqual(first);
    sender.calls[1]?.answer(pauseRes);
    await tick();
    expect(paused).toEqual([true, false]);
  });

  it("backs off 1 s doubling to 60 s, honours Retry-After capped at 300 s, and paused(false) on a backoff resend", async () => {
    const { queue, sender, timers, paused } = make();
    queue.enqueue(add());
    const delays: Array<number | null> = [];
    for (let i = 0; i < 8; i++) {
      sender.calls[i]?.answer(transient());
      await tick();
      delays.push(timers.nextDelay());
      timers.advance(timers.nextDelay() ?? 0);
    }
    expect(delays).toEqual([1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000]);
    sender.calls[8]?.answer(transient(120));
    await tick();
    expect(timers.nextDelay()).toBe(120000);
    timers.advance(120000);
    sender.calls[9]?.answer(transient(9999));
    await tick();
    expect(timers.nextDelay()).toBe(300000);
    expect(backoffDelayMs(1, null)).toBe(1000);
    expect(paused).toEqual([]);
  });

  it("reports paused(false) for a kick resend refused for sign-in", async () => {
    const { queue, sender, state, paused } = make();
    state.online = false;
    queue.enqueue(add());
    state.online = true;
    queue.kick();
    sender.calls[0]?.answer(pauseRes);
    await tick();
    expect(paused).toEqual([false]);
  });

  it("resolves a waiting undo nothing when its original op is refused", async () => {
    const { queue, sender } = make();
    const a = queue.enqueue(add());
    const u = queue.undo(a.opId);
    sender.calls[0]?.answer(permanent());
    await tick();
    expect(await u).toBe("nothing");
    expect(sender.calls.length).toBe(1);
  });

  it("treats a sender that throws synchronously as a transient failure", async () => {
    const { queue, sender, timers } = make();
    const real = sender.send.bind(sender);
    let throwOnce = true;
    sender.send = (op: LogOp) => {
      if (throwOnce) {
        throwOnce = false;
        throw new Error("boom");
      }
      return real(op);
    };
    queue.enqueue(add());
    await tick();
    expect(timers.nextDelay()).toBe(1000);
    timers.advance(1000);
    expect(sender.calls.length).toBe(1);
  });

  it("reports paused(false) when a backoff resend is refused for sign-in", async () => {
    const { queue, sender, timers, paused } = make();
    queue.enqueue(add());
    sender.calls[0]?.answer(transient());
    await tick();
    timers.advance(1000);
    sender.calls[1]?.answer(pauseRes);
    await tick();
    expect(paused).toEqual([false]);
  });

  it("calls refused before itemChanged, removes a parked op and keeps sending later same-item ops", async () => {
    const { queue, sender, events } = make();
    const a = queue.enqueue(add());
    const b = queue.enqueue(delta(1));
    const ta = track(a.outcome);
    const tb = track(b.outcome);
    events.length = 0;
    sender.calls[0]?.answer(permanent("op_expired"));
    await tick();
    expect(events[0]).toBe("r:op1:op_expired");
    expect(events[1]).toBe("c1:p1w0s1R");
    expect(ta.get()).toEqual({ kind: "parked", status: 400, code: "op_expired" });
    expect(sender.calls.length).toBe(2);
    sender.calls[1]?.answer(ok(sender.calls[1].op));
    await tick();
    expect(tb.get()?.kind).toBe("settled");
  });

  it("still calls refused for an op that already resolved queued", async () => {
    const { queue, sender, state, events } = make();
    state.online = false;
    const a = queue.enqueue(add());
    const t = track(a.outcome);
    state.online = true;
    queue.kick();
    sender.calls[0]?.answer(permanent());
    await tick();
    expect(events).toContain("r:op1:invalid");
    expect(t.get()?.kind).toBe("queued");
  });

  it("calls delivered before the op leaves pending and starts the next op before the removal is reported", async () => {
    const { queue, sender, events } = make();
    queue.enqueue(add());
    queue.enqueue(delta(1));
    events.length = 0;
    sender.calls[0]?.answer(ok(sender.calls[0].op));
    await tick();
    expect(events).toEqual(["d:op1:true", "c1:p1w0s1"]);
    expect(events.some((e) => e.endsWith("w1s0"))).toBe(false);
  });

  it("sends nothing on kick while paused for sign-in, and nothing from pause() by enqueue, timer or kick until resume", async () => {
    const { queue, sender, timers, state } = make();
    queue.enqueue(add());
    sender.calls[0]?.answer(transient());
    await tick();
    queue.pause();
    queue.kick();
    timers.advance(5000);
    queue.enqueue(add(2));
    expect(sender.calls.length).toBe(1);
    state.online = true;
    queue.kick();
    expect(sender.calls.length).toBe(1);
    queue.resume();
    expect(sender.calls.length).toBe(3);
  });

  it("sets needsRefresh for a replayed and a parked result and clears it only by refreshed", async () => {
    const { queue, sender, events } = make();
    queue.enqueue(add());
    sender.calls[0]?.answer(ok(sender.calls[0].op, { replayed: true }));
    await tick();
    expect(events.at(-1)).toBe("c1:p0w0s0R");
    queue.enqueue(add());
    sender.calls[1]?.answer(ok(sender.calls[1].op));
    await tick();
    expect(events.at(-1)).toContain("R");
    queue.refreshed(1);
    expect(events.at(-1)).toBe("c1:p0w0s0");
    queue.enqueue(add());
    sender.calls[2]?.answer(permanent());
    await tick();
    expect(events.at(-1)).toBe("c1:p0w0s0R");
  });

  it("ignores a response that arrives after reset, and reset sends nothing further", async () => {
    const { queue, sender, events, paused } = make();
    const a = queue.enqueue(add());
    const b = queue.enqueue(delta(1));
    const ta = track(a.outcome);
    const tb = track(b.outcome);
    events.length = 0;
    queue.reset();
    sender.calls[0]?.answer(pauseRes);
    await tick();
    expect(events).toEqual([]);
    expect(paused).toEqual([]);
    expect(sender.calls.length).toBe(1);
    expect(ta.get()?.kind).toBe("dropped");
    expect(tb.get()?.kind).toBe("dropped");
    queue.kick();
    expect(sender.calls.length).toBe(1);
  });

  it("cancels an unsent op and not a sent one, leaving an already queued outcome queued", async () => {
    const { queue, sender, state } = make();
    queue.enqueue(add());
    expect(queue.cancel("op1")).toBe(false);
    state.online = false;
    const b = queue.enqueue(add(2));
    const t = track(b.outcome);
    expect(queue.cancel("op2")).toBe(true);
    await tick();
    expect(t.get()?.kind).toBe("queued");
    const c = queue.enqueue(add(3));
    const tc = track(c.outcome);
    expect(queue.cancel(c.opId)).toBe(true);
    await tick();
    expect(tc.get()?.kind).toBe("queued");
    expect(queue.cancel("nope")).toBe(false);
    expect(sender.calls.length).toBe(1);
  });

  it("resolves an unresolved outcome dropped on cancel", async () => {
    const { queue, sender } = make();
    queue.enqueue(add());
    const b = queue.enqueue(add());
    const t = track(b.outcome);
    expect(queue.cancel(b.opId)).toBe(true);
    await tick();
    expect(t.get()?.kind).toBe("dropped");
    expect(sender.calls.length).toBe(1);
  });

  it("keeps a transiently failed op sent: cancel false, undo waits for the retried response then inverts", async () => {
    const { queue, sender, timers } = make();
    const a = queue.enqueue(delta(3));
    sender.calls[0]?.answer(transient());
    await tick();
    expect(queue.cancel(a.opId)).toBe(false);
    const u = queue.undo(a.opId);
    const tu = track(u.then((r) => ({ kind: r }) as unknown as Outcome));
    timers.advance(1000);
    expect(sender.calls.length).toBe(2);
    expect(tu.get()).toBeNull();
    sender.calls[1]?.answer(ok(sender.calls[1].op, { applied_delta: 3 }));
    await tick();
    expect(await u).toBe("enqueued");
    const inv = sender.calls[2]?.op;
    expect(inv?.kind).toBe("delta");
    expect(inv?.delta).toBe(-3);
    expect(inv?.day).toBe(DAY);
  });

  it("undoes a sent once add with remove, a once remove with add, and a set_count with a delta", async () => {
    const { queue, sender } = make();
    const a = queue.enqueue(add());
    const ua = queue.undo(a.opId);
    sender.calls[0]?.answer(ok(sender.calls[0].op, { applied_delta: 1 }));
    await tick();
    expect(await ua).toBe("enqueued");
    expect(sender.calls[1]?.op.kind).toBe("remove");
    sender.calls[1]?.answer(ok(sender.calls[1].op, { applied_delta: -1 }));
    await tick();
    const rem = queue.enqueue({ item_id: 2, kind: "remove", day: DAY });
    const ur = queue.undo(rem.opId);
    sender.calls[2]?.answer(ok(sender.calls[2].op, { applied_delta: -1 }));
    await tick();
    expect(await ur).toBe("enqueued");
    expect(sender.calls[3]?.op.kind).toBe("add");
    const sc = queue.enqueue({ item_id: 3, kind: "set_count", day: DAY, count: 5 });
    const us = queue.undo(sc.opId);
    sender.calls[4]?.answer(ok(sender.calls[4].op, { applied_delta: 2 }));
    await tick();
    expect(await us).toBe("enqueued");
    expect(sender.calls[5]?.op.delta).toBe(-2);
  });

  it("sends nothing for an undo at applied_delta 0, also after settlement", async () => {
    const { queue, sender } = make();
    const a = queue.enqueue(add());
    const ua = queue.undo(a.opId);
    sender.calls[0]?.answer(ok(sender.calls[0].op, { applied_delta: 0 }));
    await tick();
    expect(await ua).toBe("nothing");
    expect(await queue.undo(a.opId)).toBe("nothing");
    expect(sender.calls.length).toBe(1);
  });

  it("undoes a settled op at once with a fresh tapped_at and the original day", async () => {
    const { queue, sender, state } = make();
    const a = queue.enqueue(delta(2));
    sender.calls[0]?.answer(ok(sender.calls[0].op, { applied_delta: 2 }));
    await tick();
    state.time += 3 * 3600 * 1000;
    expect(await queue.undo(a.opId)).toBe("enqueued");
    expect(sender.calls[1]?.op.day).toBe(DAY);
    expect(sender.calls[1]?.op.tapped_at).toBe("2027-01-01T13:00:00.000Z");
    expect(sender.calls[1]?.op.tapped_at).not.toBe(sender.calls[0]?.op.tapped_at);
    expect(await queue.undo(a.opId)).toBe("nothing");
  });

  it("cancels an unsent op through undo and gives nothing for a parked or unknown original", async () => {
    const { queue, sender, state } = make();
    state.online = false;
    const a = queue.enqueue(add());
    const t = track(a.outcome);
    expect(await queue.undo(a.opId)).toBe("cancelled");
    await tick();
    expect(t.get()?.kind).toBe("queued");
    state.online = true;
    const b = queue.enqueue(add());
    sender.calls[0]?.answer(permanent());
    await tick();
    expect(await queue.undo(b.opId)).toBe("nothing");
    expect(await queue.undo("unknown")).toBe("nothing");
  });

  it("resolves an unresolved outcome dropped on the cancel path of undo", async () => {
    const { queue } = make();
    queue.enqueue(add());
    const b = queue.enqueue(add());
    const t = track(b.outcome);
    expect(await queue.undo(b.opId)).toBe("cancelled");
    expect(t.get()?.kind).toBe("dropped");
  });

  it("resolves a waiting undo nothing on reset and on discardItem, enqueueing no inverse", async () => {
    const { queue, sender } = make();
    const a = queue.enqueue(add(1));
    const b = queue.enqueue(add(2));
    const ua = queue.undo(a.opId);
    const ub = queue.undo(b.opId);
    queue.discardItem(1);
    expect(await ua).toBe("nothing");
    queue.reset();
    expect(await ub).toBe("nothing");
    sender.calls[0]?.answer(ok(sender.calls[0].op));
    sender.calls[1]?.answer(ok(sender.calls[1].op));
    await tick();
    expect(sender.calls.length).toBe(2);
  });

  it("discardItem resolves outcomes parked not_found, fires one empty itemChanged and silences a late response", async () => {
    const { queue, sender, events, paused } = make();
    const a = queue.enqueue(add());
    const b = queue.enqueue(delta(1));
    const ta = track(a.outcome);
    const tb = track(b.outcome);
    events.length = 0;
    queue.discardItem(1);
    expect(events).toEqual(["c1:p0w0s0"]);
    await tick();
    expect(ta.get()).toEqual({ kind: "parked", status: 404, code: "not_found" });
    expect(tb.get()).toEqual({ kind: "parked", status: 404, code: "not_found" });
    sender.calls[0]?.answer(pauseRes);
    await tick();
    expect(events).toEqual(["c1:p0w0s0"]);
    expect(paused).toEqual([]);
    expect(sender.calls.length).toBe(1);
  });

  it("reports waiting and syncing counts through subscribe", () => {
    const { queue, events } = make();
    queue.enqueue(add());
    queue.enqueue(delta(1));
    expect(events).toEqual(["c1:p1w0s1", "c1:p2w1s1"]);
  });

  it("resolves a waiter queued when its head ends transient or pause", async () => {
    const { queue, sender } = make();
    queue.enqueue(add(1));
    const b = queue.enqueue(delta(1, 1));
    const tb = track(b.outcome);
    sender.calls[0]?.answer(transient());
    await tick();
    expect(tb.get()?.kind).toBe("queued");
    queue.enqueue(add(2));
    const d = queue.enqueue(delta(1, 2));
    const td = track(d.outcome);
    sender.calls[1]?.answer(pauseRes);
    await tick();
    expect(td.get()?.kind).toBe("queued");
  });

  it("sends the head first on timer, kick and resume when a later same-item op waits", async () => {
    for (const how of ["timer", "kick", "resume"] as const) {
      const { queue, sender, timers } = make();
      queue.enqueue(add());
      queue.enqueue(delta(1));
      sender.calls[0]?.answer(transient());
      await tick();
      expect(sender.calls.length).toBe(1);
      if (how === "timer") {
        timers.advance(1000);
      } else if (how === "kick") {
        queue.kick();
      } else {
        queue.resume();
      }
      expect(sender.calls.length).toBe(2);
      expect(sender.calls[1]?.op.op_id).toBe("op1");
      expect(timers.count).toBe(0);
    }
  });

  it("allows cancel for an op whose only attempt ended pause, and undo sends the inverse after transient then pause", async () => {
    const { queue, sender, timers } = make();
    const a = queue.enqueue(add());
    sender.calls[0]?.answer(pauseRes);
    await tick();
    expect(queue.cancel(a.opId)).toBe(true);
    const b = queue.enqueue(delta(2));
    await tick();
    queue.resume();
    sender.calls[1]?.answer(transient());
    await tick();
    timers.advance(1000);
    sender.calls[2]?.answer(pauseRes);
    await tick();
    expect(queue.cancel(b.opId)).toBe(false);
    const u = queue.undo(b.opId);
    queue.resume();
    sender.calls[3]?.answer(ok(sender.calls[3].op, { applied_delta: 2 }));
    await tick();
    expect(await u).toBe("enqueued");
    expect(sender.calls[4]?.op.delta).toBe(-2);
  });

  it("keeps syncing at 1 in every itemChanged once a send ends with a ready same-item op queued", async () => {
    const { queue, sender, events } = make();
    queue.enqueue(add());
    queue.enqueue(delta(1));
    queue.enqueue(delta(1));
    events.length = 0;
    sender.calls[0]?.answer(ok(sender.calls[0].op));
    await tick();
    sender.calls[1]?.answer(ok(sender.calls[1].op));
    await tick();
    const changes = events.filter((e) => e.startsWith("c"));
    expect(changes.length).toBeGreaterThan(0);
    for (const c of changes) {
      expect(c.includes("s1")).toBe(true);
    }
  });

  it("dispose leaves no pending timers, and the instance is usable again", async () => {
    const { queue, sender, timers, events } = make();
    queue.enqueue(add());
    sender.calls[0]?.answer(transient());
    await tick();
    expect(timers.count).toBe(1);
    queue.dispose();
    expect(timers.count).toBe(0);
    queue.subscribe({ itemChanged: (id) => events.push(`again${id}`), delivered: () => undefined, refused: () => undefined });
    queue.kick();
    expect(sender.calls.length).toBe(2);
    expect(events).toContain("again1");
  });

  it("marks an op queued when it is enqueued while paused, and sends nothing", async () => {
    const { queue, sender } = make();
    queue.pause();
    const a = queue.enqueue(add());
    const t = track(a.outcome);
    await tick();
    expect(t.get()?.kind).toBe("queued");
    expect(sender.calls.length).toBe(0);
  });
});
