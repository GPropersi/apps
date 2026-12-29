import { describe, expect, it, vi } from "vitest";
import type { ApiResult, Destination, Routing, Rule } from "./api";
import { failureText } from "./messages";
import { effectiveDateRule } from "./routing";
import { describe as describeCard } from "./RuleCard";
import { dateAdapter, RuleQueue } from "./ruleQueue";
import type { QueueCtx } from "./ruleQueue";
import type { RuleKey } from "./useRouting";

const D_OK: Destination = { id: 5, kind: "discord", label: "family-server", hint: "Webhook ending k3Q", stale: false };
const D_STALE: Destination = { id: 6, kind: "webhook", label: "old-server", hint: "Webhook ending x9Z", stale: true };
const EMPTY: Routing = { kind_rules: [], date_rules: [], setup_url: null };
const notBusy = { ids: new Set<number>(), has: () => false, begin: () => undefined, end: () => undefined };

function gate<T>() {
  let open!: (v: T) => void;
  const p = new Promise<T>((r) => {
    open = r;
  });
  return { p, open };
}

const ok = (data: Routing): ApiResult<Routing> => ({ kind: "ok", data });
const noContent: ApiResult<undefined> = { kind: "ok", data: undefined };

type Setup = {
  put: ReturnType<typeof vi.fn<(id: number, rule: Rule) => Promise<ApiResult<Routing>>>>;
  clear: ReturnType<typeof vi.fn<(id: number) => Promise<ApiResult<undefined>>>>;
  hook: {
    beginWrite: ReturnType<typeof vi.fn>;
    endWrite: ReturnType<typeof vi.fn>;
    adopt: ReturnType<typeof vi.fn>;
    dropRule: ReturnType<typeof vi.fn>;
  };
  ui: Record<"overlay" | "announce" | "clearStatus" | "ruleErr" | "clearAllErrs" | "focusCard" | "ruleGone", ReturnType<typeof vi.fn>>;
  over: Partial<QueueCtx>;
  queue: RuleQueue;
};

function setup(over: Partial<QueueCtx> = {}, putImpl?: (id: number, rule: Rule) => Promise<ApiResult<Routing>>): Setup {
  const put = vi.fn(putImpl ?? (() => Promise.resolve(ok(EMPTY))));
  const clear = vi.fn((_id: number) => Promise.resolve(noContent));
  const hook = {
    beginWrite: vi.fn((key: RuleKey) => ({ key, seq: 1 })),
    endWrite: vi.fn(),
    adopt: vi.fn(),
    dropRule: vi.fn(),
  };
  const ui = {
    overlay: vi.fn(),
    announce: vi.fn(),
    clearStatus: vi.fn(),
    ruleErr: vi.fn(),
    clearAllErrs: vi.fn(),
    focusCard: vi.fn(),
    ruleGone: vi.fn(),
  };
  const mutable: Partial<QueueCtx> = over;
  const queue = new RuleQueue(
    () => ({
      dests: [D_OK],
      routing: EMPTY,
      disabled: false,
      kindBusy: notBusy,
      writingKinds: new Set<number>(),
      writingDates: new Set<number>(),
      passed: false,
      hasNtfy: true,
      defaultNtfy: "main",
      defaultWriting: false,
      hook,
      kindName: () => "Birthday",
      dateKind: { id: 1, name: "Birthday" },
      ...mutable,
    }),
    ui,
    { ...dateAdapter, put, clear },
  );
  return { put, clear, hook, ui, over: mutable, queue };
}

const own = (b: Rule): Rule => ({ ...b, ntfy: "own" });
const flush = () => new Promise<void>((r) => setTimeout(r, 0));

describe("RuleQueue with the date adapter", () => {
  it("two rapid edits while the first is in flight send exactly two PUTs and the second body wins", async () => {
    const g = gate<ApiResult<Routing>>();
    let n = 0;
    const s = setup({}, () => (n++ === 0 ? g.p : Promise.resolve(ok(EMPTY))));
    s.queue.submitRule(7, own);
    s.queue.submitRule(7, (b) => ({ ...b, ntfy: "off" }));
    expect(s.put).toHaveBeenCalledTimes(1);
    g.open(ok(EMPTY));
    await vi.waitFor(() => expect(s.put).toHaveBeenCalledTimes(2));
    expect(s.put.mock.calls.map((c) => c[1].ntfy).join(",")).toBe("own,off");
    await flush();
    expect(s.ui.announce).toHaveBeenCalledTimes(1);
    expect(s.ui.announce).toHaveBeenCalledWith("This date saved.");
  });

  it("a queued Reset behind an in-flight PUT is sent after it settles and announces the reset", async () => {
    const g = gate<ApiResult<Routing>>();
    const s = setup({}, () => g.p);
    s.queue.submitRule(7, own);
    s.queue.submitReset(7);
    expect(s.clear).not.toHaveBeenCalled();
    g.open(ok(EMPTY));
    await vi.waitFor(() => expect(s.clear).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(s.ui.announce).toHaveBeenCalledWith("This date is back to default."));
    expect(s.hook.dropRule).toHaveBeenCalledTimes(1);
    expect(s.hook.beginWrite.mock.calls.map((c) => (c[0] as RuleKey).scope).join(",")).toBe("date,date");
  });

  it("a date write started by another queue instance is blocked, and a kind busy under the same id is not", () => {
    const blockedByDate = setup({ writingDates: new Set([7]) });
    blockedByDate.queue.submitRule(7, own);
    expect(blockedByDate.hook.beginWrite).not.toHaveBeenCalled();
    const kindBusyOnly = setup({ writingKinds: new Set([7]), kindBusy: { ...notBusy, has: (id: number) => id === 7 } });
    kindBusyOnly.queue.submitRule(7, own);
    expect(kindBusyOnly.hook.beginWrite).toHaveBeenCalledTimes(1);
    expect((kindBusyOnly.hook.beginWrite.mock.calls[0][0] as RuleKey).scope).toBe("date");
  });

  it("a date Own topic announcement names the kind, and says nothing is sent when the viewer has no ntfy", async () => {
    const withNtfy = setup();
    withNtfy.queue.submitRule(7, own);
    await vi.waitFor(() =>
      expect(withNtfy.ui.announce).toHaveBeenCalledWith("This date now uses the Birthday own topic. Subscribe on the setup page."),
    );
    const noNtfy = setup({ hasNtfy: false });
    noNtfy.queue.submitRule(7, own);
    await vi.waitFor(() =>
      expect(noNtfy.ui.announce).toHaveBeenCalledWith(
        "This date now uses the Birthday own topic. It sends nothing until you set up ntfy.",
      ),
    );
  });

  it("announces nothing while the date is passed on success or failure, and a success still adopts", async () => {
    const good = setup({ passed: true });
    good.queue.submitRule(7, own);
    await vi.waitFor(() => expect(good.hook.adopt).toHaveBeenCalledTimes(1));
    await flush();
    expect(good.ui.announce).not.toHaveBeenCalled();
    const bad = setup({ passed: true }, () => Promise.resolve({ kind: "invalid_rule" }));
    bad.queue.submitRule(7, own);
    await vi.waitFor(() => expect(bad.hook.endWrite).toHaveBeenCalledTimes(1));
    expect(bad.ui.announce).not.toHaveBeenCalled();
    expect(bad.ui.ruleErr).not.toHaveBeenCalledWith(7, failureText("invalid_rule"));
  });

  it("not_found clears the overlay, ends the write failed and calls back, with no announcement or field error", async () => {
    const s = setup({}, () => Promise.resolve({ kind: "not_found" }));
    s.queue.submitRule(7, own);
    await vi.waitFor(() => expect(s.ui.ruleGone).toHaveBeenCalledTimes(1));
    expect(s.hook.endWrite).toHaveBeenCalledWith(expect.anything(), "failed");
    expect(s.ui.overlay).toHaveBeenLastCalledWith(7, null);
    expect(s.ui.announce).not.toHaveBeenCalled();
    expect(s.ui.focusCard).not.toHaveBeenCalled();
    expect(s.ui.ruleErr).toHaveBeenCalled();
    expect(s.ui.ruleErr.mock.calls.every((c) => c[1] === "")).toBe(true);
  });

  it("the queue's own request in writingDates never blocks its next change, but blocks once it is not its own", async () => {
    const live = new Set<number>();
    const g = gate<ApiResult<Routing>>();
    let n = 0;
    const s = setup({ writingDates: live }, () => (n++ === 0 ? g.p : Promise.resolve(ok(EMPTY))));
    s.hook.beginWrite.mockImplementation((key: RuleKey) => {
      live.add(key.id);
      return { key, seq: 1 };
    });
    s.hook.endWrite.mockImplementation(() => {
      live.clear();
    });
    s.queue.submitRule(7, own);
    expect(live.has(7)).toBe(true);
    s.queue.submitRule(7, (b) => ({ ...b, ntfy: "off" }));
    g.open(ok(EMPTY));
    await vi.waitFor(() => expect(s.put).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(live.size).toBe(0));
    live.add(7);
    s.queue.submitRule(7, own);
    expect(s.put).toHaveBeenCalledTimes(2);
  });

  it("destination_not_found shows its message and ends the write failed", async () => {
    const s = setup({}, () => Promise.resolve({ kind: "destination_not_found" }));
    s.queue.submitRule(7, own);
    await vi.waitFor(() => expect(s.ui.announce).toHaveBeenCalledWith(failureText("destination_not_found")));
    expect(s.ui.ruleErr).toHaveBeenCalledWith(7, failureText("destination_not_found"));
    expect(s.hook.endWrite).toHaveBeenCalledWith(expect.anything(), "failed");
    expect(s.ui.ruleGone).not.toHaveBeenCalled();
  });

  it("with no kind rule a stale destination is neither the base nor in the first write's body", async () => {
    const s = setup({ dests: [D_OK, D_STALE] });
    expect(s.queue.base(7)?.destination_ids.join(",")).toBe("5");
    s.queue.submitRule(7, own);
    await vi.waitFor(() => expect(s.put).toHaveBeenCalledTimes(1));
    expect(s.put.mock.calls[0][1].destination_ids.join(",")).toBe("5");
  });

  it("reads the live saved kind: after a re-file the next edit builds on the new kind's rule", async () => {
    const routing: Routing = {
      kind_rules: [
        { kind_id: 1, ntfy: "main", destination_ids: [] },
        { kind_id: 2, ntfy: "off", destination_ids: [5] },
      ],
      date_rules: [],
      setup_url: null,
    };
    const s = setup({ routing, dateKind: { id: 1, name: "Birthday" } });
    expect(s.queue.base(7)?.ntfy).toBe("main");
    s.over.dateKind = { id: 2, name: "Holiday" };
    s.queue.submitRule(7, (b) => ({ ...b, destination_ids: [...b.destination_ids] }));
    await vi.waitFor(() => expect(s.put).toHaveBeenCalledTimes(1));
    expect(s.put.mock.calls[0][1].ntfy).toBe("off");
    expect(s.put.mock.calls[0][1].destination_ids.join(",")).toBe("5");
  });

  it("a pending Reset overlay builds on the kind's rule, not the global default", () => {
    const routing: Routing = { kind_rules: [{ kind_id: 1, ntfy: "own", destination_ids: [] }], date_rules: [], setup_url: null };
    const g = gate<ApiResult<Routing>>();
    const s = setup({ routing }, () => g.p);
    s.queue.submitRule(7, (b) => ({ ...b, ntfy: "off" }));
    s.queue.submitReset(7);
    expect(s.queue.base(7)?.ntfy).toBe("own");
  });
});

describe("dateAdapter.inherited without routing or a kind", () => {
  const ctx = (over: Partial<QueueCtx>): QueueCtx => ({
    dests: [D_OK, D_STALE],
    routing: EMPTY,
    disabled: false,
    kindBusy: notBusy,
    writingKinds: new Set<number>(),
    writingDates: new Set<number>(),
    passed: false,
    hasNtfy: true,
    defaultNtfy: "main",
    defaultWriting: false,
    hook: { beginWrite: vi.fn(), endWrite: vi.fn(), adopt: vi.fn(), dropRule: vi.fn() },
    kindName: () => "Birthday",
    ...over,
  });

  it("falls back to the default over live destinations when routing is null", () => {
    const r = dateAdapter.inherited(7, ctx({ routing: null, dateKind: { id: 1, name: "Birthday" } }), [D_OK, D_STALE]);
    expect(`${r.ntfy}:${r.destination_ids.join(",")}`).toBe("main:5");
  });

  it("falls back to the default over live destinations when dateKind is undefined, even with a kind rule stored", () => {
    const routing: Routing = { kind_rules: [{ kind_id: 1, ntfy: "own", destination_ids: [] }], date_rules: [], setup_url: null };
    const r = dateAdapter.inherited(7, ctx({ routing }), [D_OK, D_STALE]);
    expect(`${r.ntfy}:${r.destination_ids.join(",")}`).toBe("main:5");
  });

  it("uses the kind's stored rule when routing and dateKind are both present", () => {
    const routing: Routing = { kind_rules: [{ kind_id: 1, ntfy: "own", destination_ids: [6] }], date_rules: [], setup_url: null };
    const r = dateAdapter.inherited(7, ctx({ routing, dateKind: { id: 1, name: "Birthday" } }), [D_OK, D_STALE]);
    expect(`${r.ntfy}:${r.destination_ids.join(",")}`).toBe("own:6");
  });
});

describe("date card display", () => {
  it("a date with no date rule under a muted kind rule shows the mute note with the Default chip", () => {
    const routing: Routing = { kind_rules: [{ kind_id: 1, ntfy: "off", destination_ids: [] }], date_rules: [], setup_url: null };
    const shown = describeCard(effectiveDateRule(7, 1, routing, [D_OK], "main"), [D_OK], true, { t: "date" }, true);
    expect(shown.custom).toBe(false);
    expect(shown.note?.startsWith("Reminders for this date are off")).toBe(true);
    expect(shown.rows.map((r) => r.ticked).join(",")).toBe("false");
  });

  it("with no kind rule the ticks come from live destinations only", () => {
    const shown = describeCard(effectiveDateRule(7, 1, EMPTY, [D_OK, D_STALE], "main"), [D_OK, D_STALE], true, { t: "date" }, true);
    expect(shown.rows.map((r) => `${r.id}:${r.ticked}`).join(",")).toBe("5:true,6:false");
    expect(shown.ntfy).toBe("main");
  });

  it("an inherited default under default_ntfy off shows No ntfy", () => {
    const shown = describeCard(effectiveDateRule(7, 1, EMPTY, [D_OK], "off"), [D_OK], true, { t: "date" }, true);
    expect(shown.ntfy).toBe("off");
  });
});

describe("QueueCtx default_ntfy", () => {
  it("the inherited rule reads defaultNtfy at decision time", () => {
    const s = setup();
    expect(s.queue.base(7)?.ntfy).toBe("main");
    s.over.defaultNtfy = "off";
    expect(s.queue.base(7)?.ntfy).toBe("off");
  });

  it("defaultWriting blocks every id and nothing is sent until it clears", async () => {
    const s = setup({ defaultWriting: true });
    expect(s.queue.blocked(7)).toBe(true);
    s.queue.submitRule(7, (b) => own(b));
    s.queue.submitReset(7);
    await flush();
    expect(s.put).not.toHaveBeenCalled();
    expect(s.clear).not.toHaveBeenCalled();
    s.over.defaultWriting = false;
    expect(s.queue.blocked(7)).toBe(false);
  });
});
