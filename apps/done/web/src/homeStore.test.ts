import { afterEach, describe, expect, it, vi } from "vitest";
import type { CallResult, Home, HomeItem, Settings } from "./api";
import { HomeStore } from "./homeStore";
import type { LoadReason } from "./homeStore";
import type { LogOp, LogResponse, LogSender, WriteResult } from "./writeClient";
import { WriteQueue } from "./writeQueue";

const ME = "me@example.test";
const DAY = "2027-01-05";
const NEXT = "2027-01-06";
const NOW = Date.parse("2027-01-05T10:00:00.000Z");

const S: Settings = {
  time_zone: "UTC",
  day_ends_at: 0,
  week_start: "monday",
  tap_mode: "tap",
  celebration: "goals",
  haptics: true,
  tile_look: "tint",
  scheme: "confetti",
  is_default: false,
};

type Call = { op: LogOp; answer: (r: WriteResult) => void };

class FakeSender implements LogSender {
  calls: Call[] = [];
  send(op: LogOp): Promise<WriteResult> {
    return new Promise<WriteResult>((resolve) => {
      this.calls.push({ op, answer: resolve });
    });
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
  delays(): number[] {
    return [...this.timers.values()].map((t) => t.at - this.now).sort((a, b) => a - b);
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

const flush = async (): Promise<void> => {
  for (let i = 0; i < 8; i++) {
    await Promise.resolve();
  }
};

function item(id: number, over: Partial<HomeItem> = {}): HomeItem {
  return {
    id,
    name: `Item${id}`,
    emoji: "x",
    color: 1,
    mode: "once",
    target_kind: "none",
    target_value: null,
    daily_goal: null,
    sharing_mode: "each",
    archived: false,
    has_logs: false,
    members: [],
    today: { done: false, count: 0, day_total: 0, by: [] },
    week: null,
    ...over,
  };
}

const home = (today: string, items: HomeItem[], settings: Settings = S): Home => ({ today, settings, items });
const okHome = (h: Home): CallResult<Home> => ({ kind: "ok", status: 200, data: h });
const sessionRes: CallResult<Home> = { kind: "session", reason: "expired" };
const failRes: CallResult<Home> = { kind: "unavailable", status: 503, retryAfter: null };

function logBody(op: LogOp, over: Partial<LogResponse> = {}): LogResponse {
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
const okWrite = (op: LogOp, over: Partial<LogResponse> = {}): WriteResult => ({ kind: "ok", status: 200, body: logBody(op, over) });

let visibility = "visible";
Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });

function make() {
  const loads: Array<{ resolve: (r: CallResult<Home>) => void }> = [];
  const sender = new FakeSender();
  const timers = new FakeTimers();
  const st = {
    now: NOW,
    online: true,
    cur: S as Settings | null,
    applied: 0,
    saves: 0,
    signedOut: false,
    sessions: [] as boolean[],
    loadOk: 0,
    announced: [] as string[],
    emits: 0,
    seq: 0,
    viewer: ME as string | null,
  };
  const queue = new WriteQueue({
    sender,
    clock: { now: () => new Date(st.now) },
    ids: { next: () => `op${++st.seq}` },
    timers,
    connectivity: { online: () => st.online },
    session: { paused: () => undefined },
  });
  const store = new HomeStore({
    loader: {
      load: () =>
        new Promise<CallResult<Home>>((resolve) => {
          loads.push({ resolve });
        }),
    },
    settings: {
      applyLoad: (d) => {
        st.applied += 1;
        st.cur = d;
      },
      confirmed: () => st.cur,
      saveCount: () => st.saves,
    },
    clock: { now: () => new Date(st.now) },
    timers,
    session: {
      reportSession: (started) => st.sessions.push(started),
      reportLoadOk: () => {
        st.loadOk += 1;
      },
      signedOut: () => st.signedOut,
    },
    viewer: { email: () => st.viewer },
    announcer: { announce: (text) => st.announced.push(text) },
    queue,
    emit: () => {
      st.emits += 1;
    },
  });
  store.start();
  return { store, queue, sender, timers, loads, st };
}

type Made = ReturnType<typeof make>;

async function loaded(m: Made, h: Home = home(DAY, [item(1), item(2)]), reason: LoadReason = "mount"): Promise<void> {
  const before = m.loads.length;
  m.store.refresh(reason);
  m.loads[before]?.resolve(okHome(h));
  await flush();
}

const tapAdd = (id = 1, day = DAY) => ({ item_id: id, kind: "add" as const, day });
const doneOf = (m: Made, id = 1): boolean | undefined => m.store.view(ME).items?.find((i) => i.id === id)?.today.done;

afterEach(() => {
  visibility = "visible";
  vi.restoreAllMocks();
});

describe("loading", () => {
  it("applies a load, hands its settings on, reports success and shows the items", async () => {
    const m = make();
    await loaded(m);
    expect(m.st.applied).toBe(1);
    expect(m.st.loadOk).toBe(1);
    expect(m.store.view(ME).items?.length).toBe(2);
    expect(m.store.view(ME).today).toBe(DAY);
  });

  it("drops a stale response and keeps the newer one", async () => {
    const m = make();
    m.store.refresh("mount");
    m.store.refresh("retry");
    expect(m.loads.length).toBe(2);
    m.loads[1]?.resolve(okHome(home(DAY, [item(7)])));
    await flush();
    m.loads[0]?.resolve(okHome(home(DAY, [item(8)])));
    await flush();
    expect(m.store.view(ME).items?.map((i) => i.id).join(",")).toBe("7");
    expect(m.st.applied).toBe(1);
  });

  it("a signin refresh is not satisfied by an older load", async () => {
    const m = make();
    m.store.refresh("mount");
    m.store.refresh("signin");
    expect(m.loads.length).toBe(2);
    m.loads[0]?.resolve(okHome(home(DAY, [item(1)])));
    await flush();
    expect(m.store.view(ME).items).toBeNull();
    m.loads[1]?.resolve(okHome(home(DAY, [item(2)])));
    await flush();
    expect(m.store.view(ME).items?.map((i) => i.id).join(",")).toBe("2");
  });

  it("coalesces visibilitychange and focus into one request", async () => {
    const m = make();
    await loaded(m);
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("focus"));
    expect(m.loads.length).toBe(2);
    m.loads[1]?.resolve(okHome(home(DAY, [item(1)])));
    await flush();
    window.dispatchEvent(new Event("focus"));
    expect(m.loads.length).toBe(3);
  });

  it("ignores visibilitychange to hidden", async () => {
    const m = make();
    await loaded(m);
    visibility = "hidden";
    document.dispatchEvent(new Event("visibilitychange"));
    expect(m.loads.length).toBe(1);
  });

  it("a failed load keeps failed set through a reload and clears it on success", async () => {
    const m = make();
    await loaded(m);
    m.store.refresh("return");
    m.loads[1]?.resolve(failRes);
    await flush();
    expect(m.store.view(ME).failed).toBe(true);
    m.store.refresh("return");
    expect(m.store.view(ME).failed).toBe(true);
    m.loads[2]?.resolve(okHome(home(DAY, [item(1)])));
    await flush();
    expect(m.store.view(ME).failed).toBe(false);
  });

  it("scrolls the alert for a first load failure and Try again, not for a background failure", async () => {
    const m = make();
    m.store.refresh("mount");
    m.loads[0]?.resolve(failRes);
    await flush();
    expect(m.store.view(ME).alertScroll).toBe(1);
    await loaded(m);
    m.store.refresh("return");
    m.loads[m.loads.length - 1]?.resolve(failRes);
    await flush();
    m.store.refresh("return");
    m.loads[m.loads.length - 1]?.resolve(failRes);
    await flush();
    expect(m.store.view(ME).failed).toBe(true);
    expect(m.store.view(ME).alertScroll).toBe(1);
    m.store.retry();
    m.loads[m.loads.length - 1]?.resolve(failRes);
    await flush();
    expect(m.store.view(ME).alertScroll).toBe(2);
  });

  it("reports a session answer with started only for retry", async () => {
    const m = make();
    m.store.refresh("mount");
    m.loads[0]?.resolve(sessionRes);
    await flush();
    m.store.retry();
    m.loads[1]?.resolve(sessionRes);
    await flush();
    expect(m.st.sessions.join(",")).toBe("false,true");
  });
});

describe("sign-in prompt", () => {
  it("issues no load while the prompt is open, and retry asks for the prompt instead", () => {
    const m = make();
    m.st.signedOut = true;
    m.store.refresh("mount");
    m.store.refresh("return");
    expect(m.loads.length).toBe(0);
    m.store.retry();
    expect(m.loads.length).toBe(0);
    expect(m.st.sessions.join(",")).toBe("true");
  });

  it("does not apply a load that answers while the prompt is open", async () => {
    const m = make();
    m.store.refresh("mount");
    m.st.signedOut = true;
    m.loads[0]?.resolve(okHome(home(DAY, [item(1)])));
    await flush();
    expect(m.store.view(ME).items).toBeNull();
    expect(m.st.applied).toBe(0);
    expect(m.store.view(ME).failed).toBe(false);
  });
});

describe("day boundary", () => {
  it("schedules the timer at nextDayBoundary, refreshes at it and reschedules", async () => {
    const m = make();
    await loaded(m);
    const fourteenHours = 14 * 3600 * 1000;
    expect(m.timers.delays().join(",")).toBe(String(fourteenHours));
    m.st.now += fourteenHours;
    m.timers.advance(fourteenHours);
    expect(m.loads.length).toBe(2);
    expect(m.timers.count).toBe(1);
    m.loads[1]?.resolve(okHome(home(NEXT, [item(1)])));
    await flush();
    expect(m.timers.delays().join(",")).toBe(String(24 * 3600 * 1000));
  });

  it("a boundary load that answers the old day is tried once more after 30 seconds, never a loop", async () => {
    const m = make();
    await loaded(m);
    m.st.now += 14 * 3600 * 1000;
    m.timers.advance(14 * 3600 * 1000);
    m.loads[1]?.resolve(okHome(home(DAY, [item(1)])));
    await flush();
    expect(m.timers.delays()[0]).toBe(30_000);
    m.timers.advance(30_000);
    expect(m.loads.length).toBe(3);
    m.loads[2]?.resolve(okHome(home(DAY, [item(1)])));
    await flush();
    expect(m.timers.delays().includes(30_000)).toBe(false);
    expect(m.loads.length).toBe(3);
  });

  it("a load started before the boundary does not satisfy the boundary refresh", async () => {
    const m = make();
    await loaded(m);
    m.store.refresh("return");
    m.st.now += 14 * 3600 * 1000;
    m.timers.advance(14 * 3600 * 1000);
    expect(m.loads.length).toBe(3);
    m.loads[1]?.resolve(okHome(home(DAY, [item(9)])));
    await flush();
    expect(m.store.view(ME).items?.map((i) => i.id).join(",")).toBe("1,2");
  });

  it("rolls the held home forward only after the device day passes the applied load's day", async () => {
    const m = make();
    // the device clock is already a day ahead of the server's day when the load starts
    m.st.now = Date.parse("2027-01-06T01:00:00.000Z");
    await loaded(m, home(DAY, [item(1, { today: { done: true, count: 1, day_total: 1, by: [{ email: ME, count: 1 }] } })]));
    expect(doneOf(m)).toBe(true);
    expect(m.store.view(ME).today).toBe(DAY);
    m.st.now = Date.parse("2027-01-07T01:00:00.000Z");
    expect(doneOf(m)).toBe(false);
    expect(m.store.view(ME).today).toBe("2027-01-07");
  });

  it("rolls locally at the boundary even when the refresh fails, and keeps the rolled day", async () => {
    const m = make();
    await loaded(m);
    m.st.now += 14 * 3600 * 1000;
    m.timers.advance(14 * 3600 * 1000);
    expect(m.store.view(ME).today).toBe(NEXT);
    expect(doneOf(m)).toBe(false);
    m.loads[1]?.resolve(failRes);
    await flush();
    expect(m.store.view(ME).today).toBe(NEXT);
    expect(m.store.view(ME).failed).toBe(true);
    expect(m.loads.length).toBe(2);
  });

  it("survives a zone the runtime rejects without throwing or scheduling", async () => {
    const m = make();
    await loaded(m);
    m.st.cur = { ...S, time_zone: "Not/AZone" };
    expect(() => m.store.view(ME)).not.toThrow();
    m.store.refresh("mount");
    m.loads[1]?.resolve(okHome(home(DAY, [item(1)], { ...S, time_zone: "Not/AZone" })));
    await flush();
    expect(m.timers.count).toBe(0);
  });
});

describe("tapDay", () => {
  it("returns the device's day, clears the item's failure and asks for nothing on the same day", async () => {
    const m = make();
    await loaded(m);
    expect(m.store.tapDay(1)).toBe(DAY);
    expect(m.loads.length).toBe(1);
  });

  it("rolls forward and refreshes when the device is ahead, refreshes without rolling when behind", async () => {
    const m = make();
    await loaded(m, home("2027-01-04", [item(1)]));
    expect(m.store.tapDay(1)).toBe(DAY);
    expect(m.store.view(ME).today).toBe(DAY);
    expect(m.loads.length).toBe(2);
    const m2 = make();
    await loaded(m2, home("2027-01-06", [item(1)]));
    expect(m2.store.tapDay(1)).toBe(DAY);
    expect(m2.store.view(ME).today).toBe("2027-01-06");
    expect(m2.loads.length).toBe(2);
  });

  it("fails once, announced once, when the zone is rejected", async () => {
    const m = make();
    await loaded(m);
    m.st.cur = { ...S, time_zone: "Not/AZone" };
    expect(m.store.tapDay(1)).toBeNull();
    expect(m.st.announced.length).toBe(1);
    expect(m.st.announced[0]).toBe("Couldn't save Item1. Something went wrong. Try again.");
    expect(m.store.view(ME).failures[1]).toBe("Couldn't save. Something went wrong. Try again.");
  });
});

describe("writes", () => {
  it("overlays pending ops on the view and applies a delivery in the same emit that removes the op", async () => {
    const m = make();
    await loaded(m);
    m.queue.enqueue(tapAdd());
    expect(doneOf(m)).toBe(true);
    const emit = m.st.emits;
    m.sender.calls[0]?.answer(okWrite(m.sender.calls[0].op));
    await flush();
    expect(m.st.emits).toBeGreaterThan(emit);
    expect(doneOf(m)).toBe(true);
    expect(m.store.view(ME).items?.[0]?.today.count).toBe(1);
  });

  it("never shows the tap reverted between delivery and removal", async () => {
    const m = make();
    await loaded(m);
    m.queue.enqueue(tapAdd());
    const states: Array<boolean | undefined> = [];
    m.queue.subscribe({
      itemChanged: () => states.push(doneOf(m)),
      delivered: () => undefined,
      refused: () => undefined,
    });
    m.sender.calls[0]?.answer(okWrite(m.sender.calls[0].op));
    await flush();
    expect(states.includes(false)).toBe(false);
    expect(states.length).toBeGreaterThan(0);
  });

  it("discards a load that started with a write in flight and reissues it after the write ends", async () => {
    const m = make();
    await loaded(m);
    m.queue.enqueue(tapAdd());
    m.store.refresh("return");
    expect(m.loads.length).toBe(2);
    m.loads[1]?.resolve(okHome(home(DAY, [item(1), item(2)])));
    await flush();
    expect(m.st.applied).toBe(1);
    expect(m.loads.length).toBe(2);
    m.sender.calls[0]?.answer(okWrite(m.sender.calls[0].op));
    await flush();
    expect(m.loads.length).toBe(3);
    m.loads[2]?.resolve(okHome(home(DAY, [item(1, { today: { done: true, count: 1, day_total: 1, by: [{ email: ME, count: 1 }] } }), item(2)])));
    await flush();
    expect(m.st.applied).toBe(2);
    expect(doneOf(m)).toBe(true);
  });

  it("discards a load during which a write was sent and ended", async () => {
    const m = make();
    await loaded(m);
    m.store.refresh("return");
    m.queue.enqueue(tapAdd());
    m.sender.calls[0]?.answer(okWrite(m.sender.calls[0].op));
    await flush();
    m.loads[1]?.resolve(okHome(home(DAY, [item(1)])));
    await flush();
    expect(m.st.applied).toBe(1);
    expect(m.loads.length).toBe(3);
  });

  it("discards a load during which a setting was saved", async () => {
    const m = make();
    await loaded(m);
    m.store.refresh("settings");
    m.st.saves += 1;
    m.loads[1]?.resolve(okHome(home(DAY, [item(1)])));
    await flush();
    expect(m.st.applied).toBe(1);
    expect(m.loads.length).toBe(3);
  });

  it("held ops (backoff) do not block reissuing a discarded load", async () => {
    const m = make();
    await loaded(m);
    m.queue.enqueue(tapAdd());
    m.sender.calls[0]?.answer({ kind: "transient", status: 503, code: null, retryAfter: null });
    await flush();
    m.store.refresh("return");
    m.loads[1]?.resolve(okHome(home(DAY, [item(1)])));
    await flush();
    // the op is waiting in backoff, not syncing: the load applies, with the op still overlaid
    expect(m.st.applied).toBe(2);
    expect(doneOf(m)).toBe(true);
  });

  it("an offline op does not block reissuing a discarded load", async () => {
    const m = make();
    await loaded(m);
    m.st.online = false;
    m.queue.enqueue(tapAdd());
    m.store.refresh("return");
    m.loads[1]?.resolve(okHome(home(DAY, [item(1)])));
    await flush();
    expect(m.sender.calls.length).toBe(0);
    expect(m.st.applied).toBe(2);
    expect(doneOf(m)).toBe(true);
  });

  it("an op held for sign-in does not block reissuing a discarded load", async () => {
    const m = make();
    await loaded(m);
    m.queue.pause();
    m.queue.enqueue(tapAdd());
    m.store.refresh("return");
    m.loads[1]?.resolve(okHome(home(DAY, [item(1)])));
    await flush();
    expect(m.sender.calls.length).toBe(0);
    expect(m.st.applied).toBe(2);
    expect(doneOf(m)).toBe(true);
  });

  it("a discarded return load still clears a seen failure when it is reissued and applied", async () => {
    const m = make();
    await loaded(m);
    m.store.open();
    await flush();
    m.queue.enqueue(tapAdd());
    m.sender.calls[0]?.answer({ kind: "permanent", status: 400, code: "cross_site", field: null });
    await flush();
    m.loads[m.loads.length - 1]?.resolve(okHome(home(DAY, [item(1), item(2)])));
    await flush();
    expect(m.store.view(ME).failures[1]).toBeDefined();
    // a second write is in flight when the return load starts, so that load is discarded
    m.queue.enqueue(tapAdd(2));
    const before = m.loads.length;
    m.store.refresh("return");
    m.loads[before]?.resolve(okHome(home(DAY, [item(1), item(2)])));
    await flush();
    expect(m.store.view(ME).failures[1]).toBeDefined();
    const call = m.sender.calls[m.sender.calls.length - 1];
    call?.answer(okWrite(call.op));
    await flush();
    m.loads[m.loads.length - 1]?.resolve(okHome(home(DAY, [item(1), item(2)])));
    await flush();
    expect(m.store.view(ME).failures[1]).toBeUndefined();
  });

  it("a replayed delivery for another day gives exactly one queue refresh", async () => {
    const m = make();
    await loaded(m);
    m.queue.enqueue(tapAdd());
    const call = m.sender.calls[0];
    call?.answer(okWrite(call.op, { replayed: true, day: NEXT }));
    await flush();
    expect(m.loads.length).toBe(2);
    m.loads[1]?.resolve(okHome(home(DAY, [item(1)])));
    await flush();
    expect(m.loads.length).toBe(2);
  });

  it("a discarded load keeps its reason: a retry among them still reports for sign-in", async () => {
    const m = make();
    await loaded(m);
    m.queue.enqueue(tapAdd());
    m.store.retry();
    m.loads[1]?.resolve(okHome(home(DAY, [item(1)])));
    await flush();
    m.sender.calls[0]?.answer(okWrite(m.sender.calls[0].op));
    await flush();
    m.loads[2]?.resolve(sessionRes);
    await flush();
    expect(m.st.sessions.join(",")).toBe("true");
  });

  it("a delivered response for another day triggers one queue refresh", async () => {
    const m = make();
    await loaded(m);
    m.queue.enqueue(tapAdd());
    const call = m.sender.calls[0];
    call?.answer(okWrite(call.op, { day: NEXT }));
    await flush();
    expect(m.loads.length).toBe(2);
  });

  it("a replayed delivery keeps the tap's effect until the refresh, and one refresh replaces it", async () => {
    const m = make();
    await loaded(m);
    m.queue.enqueue(tapAdd());
    const call = m.sender.calls[0];
    call?.answer(okWrite(call.op, { replayed: true }));
    await flush();
    expect(doneOf(m)).toBe(true);
    expect(m.loads.length).toBe(2);
    m.loads[1]?.resolve(failRes);
    await flush();
    expect(doneOf(m)).toBe(true);
    expect(m.loads.length).toBe(2);
  });

  it("a refused write gives one extra applied refresh, then refreshed() once it applied", async () => {
    const m = make();
    await loaded(m);
    const refreshed = vi.spyOn(m.queue, "refreshed");
    m.queue.enqueue(tapAdd());
    m.sender.calls[0]?.answer({ kind: "permanent", status: 400, code: "invalid", field: null });
    await flush();
    expect(m.loads.length).toBe(2);
    expect(refreshed).not.toHaveBeenCalled();
    m.loads[1]?.resolve(okHome(home(DAY, [item(1), item(2)])));
    await flush();
    expect(refreshed).toHaveBeenCalledTimes(1);
    expect(m.loads.length).toBe(2);
  });

  it("a failed needsRefresh load is not retried in a loop", async () => {
    const m = make();
    await loaded(m);
    m.queue.enqueue(tapAdd());
    m.sender.calls[0]?.answer({ kind: "permanent", status: 400, code: "invalid", field: null });
    await flush();
    m.loads[1]?.resolve(failRes);
    await flush();
    expect(m.loads.length).toBe(2);
  });

  it("names the item and announces each refusal exactly once", async () => {
    const m = make();
    await loaded(m);
    m.queue.enqueue(tapAdd());
    m.sender.calls[0]?.answer({ kind: "permanent", status: 400, code: "op_expired", field: null });
    await flush();
    expect(m.st.announced.length).toBe(1);
    expect(m.st.announced[0]).toBe("Couldn't save Item1. That change is too old to save.");
    expect(m.store.view(ME).failures[1]).toBe("Couldn't save. That change is too old to save.");
  });

  it("uses the unnamed text for an item it does not know", async () => {
    const m = make();
    m.queue.enqueue(tapAdd(5));
    m.sender.calls[0]?.answer({ kind: "permanent", status: 404, code: "not_found", field: null });
    await flush();
    expect(m.st.announced[0]).toBe("Couldn't save. This item is no longer available.");
  });
});

describe("failure texts", () => {
  async function withFailure(m: Made, whileOpen: boolean): Promise<void> {
    await loaded(m);
    if (whileOpen) {
      m.store.open();
      await flush();
    }
    m.queue.enqueue(tapAdd());
    m.sender.calls[0]?.answer({ kind: "permanent", status: 400, code: "cross_site", field: null });
    await flush();
    // finish the refusal's own reload
    m.loads[m.loads.length - 1]?.resolve(okHome(home(DAY, [item(1), item(2)])));
    await flush();
  }

  it("survives the refusal's own reload and a queue, signin and settings load", async () => {
    const m = make();
    await withFailure(m, true);
    expect(m.store.view(ME).failures[1]).toBe("Couldn't save. Reload the page and try again.");
    for (const r of ["queue", "signin", "settings"] as const) {
      await loaded(m, home(DAY, [item(1), item(2)]), r);
    }
    expect(m.store.view(ME).failures[1]).toBe("Couldn't save. Reload the page and try again.");
  });

  it("a return load clears a failure that was already on screen", async () => {
    const m = make();
    await withFailure(m, true);
    await loaded(m, home(DAY, [item(1)]), "return");
    expect(m.store.view(ME).failures[1]).toBeUndefined();
  });

  it("keeps a failure that landed while Today was closed until it has been shown", async () => {
    const m = make();
    await withFailure(m, false);
    await loaded(m, home(DAY, [item(1)]), "return");
    expect(m.store.view(ME).failures[1]).toBe("Couldn't save. Reload the page and try again.");
    m.store.open();
    await flush();
    await loaded(m, home(DAY, [item(1)]), "return");
    expect(m.store.view(ME).failures[1]).toBeUndefined();
  });

  it("keeps a failure set while the page is hidden", async () => {
    const m = make();
    m.store.open();
    visibility = "hidden";
    await withFailure(m, false);
    visibility = "visible";
    await loaded(m, home(DAY, [item(1)]), "return");
    expect(m.store.view(ME).failures[1]).toBeDefined();
  });

  it("mount, open, close, mount, open run synchronously keep an unseen failure", async () => {
    const m = make();
    await withFailure(m, false);
    m.store.refresh("mount");
    m.store.open();
    m.store.close();
    m.store.refresh("mount");
    m.store.open();
    m.loads[m.loads.length - 1]?.resolve(okHome(home(DAY, [item(1)])));
    await flush();
    expect(m.store.view(ME).failures[1]).toBeDefined();
  });

  it("is cleared by the tile's next activation and when an applied load no longer holds the item", async () => {
    const m = make();
    await withFailure(m, true);
    m.store.clearFailure(1);
    expect(m.store.view(ME).failures[1]).toBeUndefined();
    await withFailure(m, true);
    await loaded(m, home(DAY, [item(1, { archived: true })]), "queue");
    expect(m.store.view(ME).failures[1]).toBeUndefined();
  });
});

describe("settingsChanged", () => {
  it("requests one settings load for each changed value and moves the timer", async () => {
    const m = make();
    await loaded(m);
    m.store.settingsChanged();
    expect(m.loads.length).toBe(1);
    m.st.cur = { ...S, day_ends_at: 3 };
    m.store.settingsChanged();
    expect(m.loads.length).toBe(2);
    expect(m.timers.count).toBe(1);
    m.store.settingsChanged();
    expect(m.loads.length).toBe(2);
    m.st.cur = { ...S, day_ends_at: 3, week_start: "sunday" };
    m.store.settingsChanged();
    expect(m.loads.length).toBe(3);
    m.st.cur = { ...S, day_ends_at: 3, week_start: "sunday", time_zone: "Europe/Rome" };
    m.store.settingsChanged();
    expect(m.loads.length).toBe(4);
  });

  it("does nothing without a held home", () => {
    const m = make();
    m.st.cur = { ...S, day_ends_at: 3 };
    m.store.settingsChanged();
    expect(m.loads.length).toBe(0);
  });
});

describe("reset and lifecycle", () => {
  it("clears data and failures, calls queue.reset and never applies a load that resolves afterwards", async () => {
    const m = make();
    await loaded(m);
    const reset = vi.spyOn(m.queue, "reset");
    m.store.refresh("return");
    m.store.reset();
    expect(reset).toHaveBeenCalledTimes(1);
    expect(m.store.view(ME).items).toBeNull();
    expect(m.timers.count).toBe(0);
    m.loads[1]?.resolve(okHome(home(DAY, [item(1)])));
    await flush();
    expect(m.store.view(ME).items).toBeNull();
    expect(m.st.applied).toBe(1);
  });

  it("after reset with a write in flight the next load is applied with no old op overlaid", async () => {
    const m = make();
    await loaded(m);
    m.queue.enqueue(tapAdd());
    m.store.reset();
    await loaded(m, home(DAY, [item(1)]));
    expect(m.st.applied).toBe(2);
    expect(doneOf(m)).toBe(false);
    m.sender.calls[0]?.answer(okWrite(m.sender.calls[0].op));
    await flush();
    expect(doneOf(m)).toBe(false);
  });

  it("discardItem with a write in flight lets a load apply without the old op", async () => {
    const m = make();
    await loaded(m);
    m.queue.enqueue(tapAdd());
    m.queue.discardItem(1);
    await loaded(m, home(DAY, [item(1)]), "return");
    expect(m.st.applied).toBe(2);
    expect(doneOf(m)).toBe(false);
  });

  it("start, dispose, start works again: an enqueue changes the view", async () => {
    const m = make();
    await loaded(m);
    m.store.dispose();
    expect(m.timers.count).toBe(0);
    m.store.start();
    m.queue.enqueue(tapAdd());
    expect(doneOf(m)).toBe(true);
  });

  it("dispose removes the page listeners", async () => {
    const m = make();
    await loaded(m);
    m.store.dispose();
    window.dispatchEvent(new Event("focus"));
    expect(m.loads.length).toBe(1);
  });
});
