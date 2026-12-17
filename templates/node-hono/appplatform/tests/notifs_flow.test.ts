// Ports every test in test_notifs_flow.py to notifs_flow.ts. Two Python cases have no twin: the implicit exception
// context (JavaScript has no `__context__`; the cause-cycle test below replaces it) and the thread race (see TestLimiter).
import { describe, expect, it } from "vitest";
import { NotifsError, NotifsRetryable, NotifsUnconfigured, type Message, type Result } from "../notifs.js";
import {
  MSG_NO_DEST_MATCHED,
  MSG_NO_PERSONAL_DST,
  MSG_NO_PUBLISHER,
  TestLimiter,
  isNotifsErr,
  isNotifsMsg,
  notifsSetupUrl,
  notifsStatus,
  sendWithPublisher,
  testMessage,
} from "../notifs_flow.js";

describe("notifs_flow", () => {
  it("setup url escapes", () => {
    expect(notifsSetupUrl("apps_demo", "u_1", "My App")).toBe("https://notifs-setup.4irl.app/?app=apps_demo&user=u_1&name=My+App");
    expect(notifsSetupUrl("a&b", "x y", "café & co")).toBe(
      "https://notifs-setup.4irl.app/?app=a%26b&user=x+y&name=caf%C3%A9+%26+co",
    );
    // quote_plus encodes the marks encodeURIComponent leaves alone.
    expect(notifsSetupUrl("a", "b", "it's (x)*!")).toBe("https://notifs-setup.4irl.app/?app=a&user=b&name=it%27s+%28x%29%2A%21");
  });

  it("classifiers", () => {
    const ne = new NotifsError(422, "error: " + MSG_NO_PUBLISHER + " (x)");
    const wrapped = new Error("send", { cause: ne });

    expect([notifsStatus(wrapped), notifsStatus(new Error("x")), notifsStatus(null)]).toEqual([422, 0, 0]);
    expect(isNotifsErr(wrapped) && isNotifsErr(new NotifsUnconfigured()) && isNotifsErr(new NotifsRetryable("x"))).toBe(true);
    expect(isNotifsErr(new Error("db down")) || isNotifsErr(null)).toBe(false);
    expect(isNotifsMsg(wrapped, MSG_NO_PUBLISHER)).toBe(true);
    expect(isNotifsMsg(wrapped, MSG_NO_DEST_MATCHED)).toBe(false);
    expect(isNotifsMsg(new NotifsError(400, MSG_NO_PUBLISHER), MSG_NO_PUBLISHER)).toBe(false); // must be a 422
    expect(isNotifsMsg(new Error(MSG_NO_PUBLISHER), MSG_NO_PUBLISHER) || isNotifsMsg(null, MSG_NO_PUBLISHER)).toBe(false);
  });

  it("a cause cycle ends", () => {
    const a = new Error("a");
    const b = new Error("b", { cause: a });
    a.cause = b;
    expect([notifsStatus(a), isNotifsErr(a)]).toEqual([0, false]);
  });

  it("message constants", () => {
    expect(MSG_NO_PUBLISHER).toBe("app has no ntfy publisher");
    expect(MSG_NO_PERSONAL_DST).toBe("personal destination not available for recipient");
    expect(MSG_NO_DEST_MATCHED).toBe("no destination matched");
  });
});

describe("TestLimiter", () => {
  it("allows once per cooldown", () => {
    let t = 1000;
    const lim = new TestLimiter(30, () => t);
    expect(lim.allow("a")).toEqual([true, 0]);
    t += 10;
    expect(lim.allow("a")).toEqual([false, 20]);
    expect(lim.allow("b")[0]).toBe(true);
    t += 19.5;
    expect(lim.allow("a")[0]).toBe(false); // just before the cooldown ends
    t += 0.5; // exactly 30 s since "a" was recorded (all steps exactly representable)
    expect(lim.allow("a")[0]).toBe(true);
  });

  it("prunes expired keys", () => {
    let t = 1000;
    const lim = new TestLimiter(30, () => t);
    lim.allow("a");
    lim.allow("b");
    t += 31;
    lim.allow("c");
    expect(lim.trackedKeys()).toBe(1);
  });

  // The Python thread test has no JavaScript twin: `allow` is one synchronous step, so callers interleaved at `await`
  // points cannot both pass. This pins that the callers of one tick and of later ticks see one winner.
  it("callers on one key across ticks have one winner", async () => {
    const lim = new TestLimiter(30, () => 1000);
    const wins = await Promise.all(
      Array.from({ length: 20 }, async (_, i) => {
        await new Promise((r) => setImmediate(r));
        if (i % 2 === 0) await Promise.resolve();
        return lim.allow("same")[0];
      }),
    );
    expect([wins.length, wins.filter(Boolean).length]).toEqual([20, 1]);
  });

  it("the default clock is monotonic seconds", () => {
    const lim = new TestLimiter(30);
    expect(lim.allow("a")[0]).toBe(true);
    const [ok, wait] = lim.allow("a");
    expect(ok).toBe(false);
    expect(wait > 29 && wait <= 30).toBe(true);
  });
});

describe("testMessage", () => {
  it("builds a per click message", () => {
    const m = testMessage("T", "B", "a@example.test", "ntfy", "ntfy-0123456789abcdef", null, 1700000000000000123n);
    expect([m.channel, m.recipient, m.via, m.title, m.body]).toEqual(["all", "a@example.test", "ntfy", "T", "B"]);
    expect(/^test-ntfy-0123456789abcdef-\d+$/.test(m.idempotencyKey)).toBe(true);
    const m2 = testMessage("T", "B", "a@example.test", "ntfy", "ntfy-0123456789abcdef", null, 1700000000000000124n);
    expect(m.idempotencyKey === m2.idempotencyKey).toBe(false);
    const long = testMessage("T", "B", "r", "personal", "dst-123456-0123456789abcdef", [7], 1700000000000000123n);
    expect(long.idempotencyKey.length < 200 && /^[\x20-\x7e]+$/.test(long.idempotencyKey)).toBe(true);
    expect(long.personalDestinationIds).toEqual([7]);
    expect(testMessage("T", "B", "r", "ntfy", "k").idempotencyKey.startsWith("test-k-")).toBe(true);
  });

  it("two clicks without a clock never share a key", () => {
    const keys = new Set(Array.from({ length: 50 }, () => testMessage("T", "B", "r", "ntfy", "k").idempotencyKey));
    expect(keys.size).toBe(50);
  });
});

class StubNotifier {
  sends: Message[] = [];
  ensure = 0;
  constructor(
    private readonly sendErrs: (Error | null)[] = [],
    private readonly ensureErr: Error | null = null,
  ) {}

  async send(m: Message): Promise<Result> {
    this.sends.push(m);
    const err = this.sendErrs[this.sends.length - 1];
    if (err) throw err;
    return { status: 202, messageId: "", duplicate: false };
  }

  async ensurePublisher(): Promise<void> {
    this.ensure += 1;
    if (this.ensureErr) throw this.ensureErr;
  }
}

const noPub = (): NotifsError => new NotifsError(422, MSG_NO_PUBLISHER);
const M: Message = { channel: "all", idempotencyKey: "k", recipient: "r" };

async function rejection(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (err) {
    return err;
  }
  throw new Error("expected a rejection");
}

describe("sendWithPublisher", () => {
  it("ok first time", async () => {
    const s = new StubNotifier();
    const res = await sendWithPublisher(s, M);
    expect([res.status, s.sends.length, s.ensure]).toEqual([202, 1, 0]);
  });

  it("mints then resends with the same key", async () => {
    const s = new StubNotifier([noPub()]);
    const res = await sendWithPublisher(s, M);
    expect([res.status, s.sends.length, s.ensure]).toEqual([202, 2, 1]);
    expect(s.sends[0]?.idempotencyKey).toBe(s.sends[1]?.idempotencyKey);
  });

  it("returns a failed mint", async () => {
    const s = new StubNotifier([noPub()], new NotifsError(429, "slow down"));
    const err = await rejection(sendWithPublisher(s, M));
    expect([notifsStatus(err), s.sends.length]).toEqual([429, 1]);
  });

  it("a second missing publisher is not looped", async () => {
    const s = new StubNotifier([noPub(), noPub()]);
    const err = await rejection(sendWithPublisher(s, M));
    expect([isNotifsMsg(err, MSG_NO_PUBLISHER), s.sends.length, s.ensure]).toEqual([true, 2, 1]);
  });

  it("leaves other errors alone", async () => {
    const other = new NotifsError(422, MSG_NO_DEST_MATCHED);
    const s = new StubNotifier([other]);
    const err = await rejection(sendWithPublisher(s, M));
    expect(err === other).toBe(true);
    expect([s.sends.length, s.ensure]).toEqual([1, 0]);
  });

  it("a non notifs error that merely names the message is left alone", async () => {
    const plain = new Error(MSG_NO_PUBLISHER);
    const s = new StubNotifier([plain]);
    expect((await rejection(sendWithPublisher(s, M))) === plain).toBe(true);
    expect(s.ensure).toBe(0);
  });
});
