// Ports fastapi-react `test_notify_ntfy.py`: the ntfy phone-push routes (set up, reset the password, send a test).
import { describe, expect, it } from "vitest";

import { NotifsError, NotifsRetryable, NotifsUnconfigured } from "../../appplatform/notifs.js";
import { MSG_NO_DEST_MATCHED, MSG_NO_PUBLISHER, notifsSetupUrl } from "../../appplatform/notifs_flow.js";
import { type ApiHarness, EMAIL } from "./api_harness.js";
import {
  noNotifierHarness,
  notifsHarness,
  ntfyPost,
  OTHER,
  outcome,
  setUp,
  TEST_BODY,
  TEST_COOLDOWN_S,
} from "./notify_helpers.js";

const SETUP = "/api/notify/ntfy";
const RESET = "/api/notify/ntfy/reset";
const TEST = "/api/notify/ntfy/test";

function notifier(hn: ApiHarness): NonNullable<ApiHarness["notifier"]> {
  if (hn.notifier === null) throw new Error("no notifier");
  return hn.notifier;
}

interface Setup {
  user_id: string;
  setup_url: string;
  password: string | null;
  phone?: { ntfy: boolean; destinations: number; stale_destinations: number };
}

describe("set up", () => {
  it("the first call returns the password once and the repeat returns null", async () => {
    const hn = notifsHarness();
    const first = (await (await ntfyPost(hn, SETUP)).json()) as Setup;
    expect(first.password).toBe("first-pw");
    expect(first.user_id).toBe("u-1");
    expect(first.phone).toEqual({ ntfy: true, destinations: 0, stale_destinations: 0 });
    const again = (await (await ntfyPost(hn, SETUP)).json()) as Setup;
    expect(again.password).toBeNull();
    expect(again.user_id).toBe("u-1");
    expect(notifier(hn).provisionCalls).toBe(1);
  });

  it("uses the normalised email for the row and the notifier", async () => {
    const hn = notifsHarness();
    expect((await ntfyPost(hn, SETUP, { as: "User@Example.TEST" })).status).toBe(200);
    expect(hn.db.ntfyUsers.get("user@example.test")).toBe("u-1");
    expect([...notifier(hn).provisioned.keys()]).toEqual(["user@example.test"]);
  });

  it("a hyphenated app name appears verbatim in the link", async () => {
    const hn = notifsHarness("my-app", "my_app");
    const body = (await (await ntfyPost(hn, SETUP)).json()) as Setup;
    expect(body.setup_url).toBe(notifsSetupUrl("apps_my_app", "u-1", "my-app"));
    expect((await ntfyPost(hn, TEST)).status).toBe(200);
    expect(notifier(hn).sends[0]?.title).toBe("my-app test notification");
  });

  it("without a notifier is notify_unavailable", async () => {
    const hn = noNotifierHarness();
    expect(await outcome(await ntfyPost(hn, SETUP))).toEqual([500, "notify_unavailable"]);
    expect(hn.db.ntfyUsers.size).toBe(0);
  });

  it.each<[string, Error]>([
    ["500", new NotifsError(500, "boom")],
    ["transport", new NotifsRetryable("net")],
    ["unconfigured", new NotifsUnconfigured("no key")],
  ])("a provision failure (%s) is notify_unavailable and stores nothing", async (_n, err) => {
    const hn = notifsHarness();
    notifier(hn).provisionErr = err;
    expect(await outcome(await ntfyPost(hn, SETUP))).toEqual([500, "notify_unavailable"]);
    expect(hn.db.ntfyUsers.size).toBe(0);
  });

  it("a provision with an empty user id is notify_unavailable", async () => {
    const hn = notifsHarness();
    notifier(hn).provision = () => Promise.resolve({ userId: "", personHash: "", password: "pw" });
    expect(await outcome(await ntfyPost(hn, SETUP))).toEqual([500, "notify_unavailable"]);
    expect(hn.db.ntfyUsers.size).toBe(0);
  });

  it("a local write failure is 500 internal with no password anywhere, and the retry works", async () => {
    const hn = notifsHarness();
    hn.db.failSetNtfy = new Error("write failed");
    const res = await ntfyPost(hn, SETUP);
    const text = await res.text();
    expect([res.status, (JSON.parse(text) as { error: string }).error]).toEqual([500, "internal"]);
    expect(text.includes("first-pw") || hn.logs.join("\n").includes("first-pw")).toBe(false);
    expect(hn.db.ntfyUsers.size).toBe(0);
    hn.db.failSetNtfy = null;
    const retry = (await (await ntfyPost(hn, SETUP)).json()) as Setup;
    expect(retry.password).toBeNull(); // the hub already issued the password: the lost one needs a reset
    expect(hn.db.ntfyUsers.get(EMAIL)).toBe("u-1");
  });

  it("a phone read failing after the mutation keeps the secret and the row", async () => {
    const hn = notifsHarness();
    hn.db.failCounts = new Error("count failed");
    const body = (await (await ntfyPost(hn, SETUP)).json()) as Setup;
    expect(body.password).toBe("first-pw");
    expect("phone" in body).toBe(false);
    expect(hn.db.ntfyUsers.get(EMAIL)).toBe("u-1");
  });

  it("logs never hold secrets, urls or emails", async () => {
    const hn = notifsHarness();
    notifier(hn).provisionErr = new NotifsError(500, `upstream failure for ${EMAIL}`);
    await ntfyPost(hn, SETUP);
    const lines = hn.logs.join("\n");
    expect(lines.includes("notify failed")).toBe(true);
    expect(lines.includes(EMAIL) || lines.includes("upstream failure")).toBe(false);
  });

  it("concurrent first provisions give one password and one provision", async () => {
    const hn = notifsHarness();
    const n = notifier(hn);
    let release: () => void = () => undefined;
    n.provisionGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const entered = new Promise<void>((resolve) => {
      n.provisionEntered = resolve;
    });
    const first = ntfyPost(hn, SETUP);
    await entered;
    const second = ntfyPost(hn, SETUP);
    await new Promise((resolve) => setTimeout(resolve, 300)); // the second waits on the per-person lock
    expect(n.provisionCalls).toBe(1);
    release();
    const bodies = (await Promise.all([first, second].map(async (p) => (await p).json()))) as Setup[];
    expect(bodies.map((b) => b.password).sort()).toEqual(["first-pw", null]);
    expect(n.provisionCalls).toBe(1);
  });
});

describe("reset and test preconditions", () => {
  it.each([RESET, TEST])("%s without a set-up person is 409 ntfy_not_set_up and starts no cooldown", async (path) => {
    const hn = notifsHarness();
    expect(await outcome(await ntfyPost(hn, path))).toEqual([409, "ntfy_not_set_up"]);
    expect(await outcome(await ntfyPost(hn, path))).toEqual([409, "ntfy_not_set_up"]); // never 429
    const n = notifier(hn);
    expect(n.resetCalls === 0 && n.sends.length === 0).toBe(true);
  });

  it.each([RESET, TEST])("%s without a notifier is notify_unavailable", async (path) => {
    const hn = noNotifierHarness();
    hn.db.ntfyUsers.set(EMAIL, "u-1");
    expect(await outcome(await ntfyPost(hn, path))).toEqual([500, "notify_unavailable"]);
  });

  it.each([RESET, TEST])("%s with a failing precondition read is 500 internal with no cooldown", async (path) => {
    const hn = notifsHarness();
    await setUp(hn);
    hn.db.failGetNtfy = new Error("read failed");
    expect(await outcome(await ntfyPost(hn, path))).toEqual([500, "internal"]);
    hn.db.failGetNtfy = null;
    expect((await ntfyPost(hn, path)).status).toBe(200);
  });
});

describe("reset", () => {
  it("returns a new password and the setup link, preferring the hub's user id", async () => {
    const hn = notifsHarness();
    await setUp(hn);
    const kept = (await (await ntfyPost(hn, RESET)).json()) as Setup;
    expect(kept.password).toBe("reset-pw");
    expect(kept.setup_url).toBe(notifsSetupUrl("apps_demo", "u-1", "demo"));
    expect(kept.phone?.ntfy).toBe(true);
    notifier(hn).resetRes = { userId: "u-hub", password: "pw2" };
    const hub = (await (await ntfyPost(hn, RESET)).json()) as Setup;
    expect([hub.password, hub.setup_url]).toEqual(["pw2", notifsSetupUrl("apps_demo", "u-hub", "demo")]);
  });

  const RESET_ERRORS: Array<[string, Error, number, string]> = [
    ["404", new NotifsError(404, "no user"), 409, "ntfy_not_set_up"],
    ["429", new NotifsError(429, "slow"), 429, "rate_limited"],
    ["500", new NotifsError(500, "boom"), 500, "notify_unavailable"],
    ["transport", new NotifsRetryable("net"), 500, "notify_unavailable"],
    ["unconfigured", new NotifsUnconfigured("no key"), 500, "notify_unavailable"],
  ];

  it.each(RESET_ERRORS)("maps the delivery-api error (%s)", async (_n, err, status, code) => {
    const hn = notifsHarness();
    await setUp(hn);
    notifier(hn).resetErr = err;
    expect(await outcome(await ntfyPost(hn, RESET))).toEqual([status, code]);
  });

  it("an empty reset password is a 500, never a blank password", async () => {
    const hn = notifsHarness();
    await setUp(hn);
    notifier(hn).resetRes = { userId: "", password: "" };
    expect(await outcome(await ntfyPost(hn, RESET))).toEqual([500, "notify_unavailable"]);
  });
});

describe("test", () => {
  it("sends, answers the phone state and starts the cooldown", async () => {
    const hn = notifsHarness();
    await setUp(hn);
    const res = await ntfyPost(hn, TEST);
    expect([res.status, await res.json()]).toEqual([200, { phone: { ntfy: true, destinations: 0, stale_destinations: 0 } }]);
    const sent = notifier(hn).sends[0];
    expect([sent?.via, sent?.recipient, sent?.title, sent?.body, sent?.channel]).toEqual([
      "ntfy",
      EMAIL,
      "demo test notification",
      TEST_BODY,
      "all",
    ]);
    const again = await ntfyPost(hn, TEST);
    expect(await outcome(again)).toEqual([429, "rate_limited"]);
    expect(again.headers.get("retry-after")).toBe(String(TEST_COOLDOWN_S));
    hn.now += 10_000;
    expect((await ntfyPost(hn, TEST)).headers.get("retry-after")).toBe("20");
  });

  it("the cooldown is independent per person", async () => {
    const hn = notifsHarness();
    await setUp(hn);
    await ntfyPost(hn, SETUP, { as: OTHER });
    expect((await ntfyPost(hn, TEST)).status).toBe(200);
    expect((await ntfyPost(hn, TEST, { as: OTHER })).status).toBe(200);
  });

  it("idempotency keys are unique and never carry the email", async () => {
    const hn = notifsHarness();
    await setUp(hn);
    for (let i = 0; i < 3; i += 1) {
      expect((await ntfyPost(hn, TEST)).status).toBe(200);
      hn.now += (TEST_COOLDOWN_S + 1) * 1000;
    }
    const keys = notifier(hn).sends.map((m) => m.idempotencyKey);
    expect(new Set(keys).size).toBe(3);
    expect(keys.every((k) => k.startsWith("test-ntfy-") && !k.includes(EMAIL))).toBe(true);
  });

  it("a missing publisher is minted once and the send retried with the same key", async () => {
    const hn = notifsHarness();
    await setUp(hn);
    notifier(hn).sendErrs = [new NotifsError(422, MSG_NO_PUBLISHER)];
    expect((await ntfyPost(hn, TEST)).status).toBe(200);
    const n = notifier(hn);
    expect(n.ensureCalls).toBe(1);
    expect(n.sends.length).toBe(2);
    expect(n.sends[0]?.idempotencyKey).toBe(n.sends[1]?.idempotencyKey);
  });

  const TEST_ERRORS: Array<[string, Error, number, string]> = [
    ["no destination matched", new NotifsError(422, MSG_NO_DEST_MATCHED), 409, "ntfy_not_set_up"],
    ["429", new NotifsError(429, "slow"), 429, "rate_limited"],
    ["500", new NotifsError(500, "boom"), 500, "notify_unavailable"],
    ["transport", new NotifsRetryable("net"), 500, "notify_unavailable"],
    ["unconfigured", new NotifsUnconfigured("no key"), 500, "notify_unavailable"],
  ];

  it.each(TEST_ERRORS)("maps the delivery-api error (%s)", async (_n, err, status, code) => {
    const hn = notifsHarness();
    await setUp(hn);
    notifier(hn).sendErrs = [err];
    expect(await outcome(await ntfyPost(hn, TEST))).toEqual([status, code]);
  });
});
