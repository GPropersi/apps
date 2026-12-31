import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEVICE_KEY_PREFIX,
  OWNER_KEY,
  createWebPush,
  localStorageDeviceStore,
  localStorageOwnerStore,
  watchReconcile,
  type DeviceRecord,
  type DeviceStore,
  type KeyResult,
  type ListResult,
  type OwnerStore,
  type PushEnv,
  type PushRegistrationLike,
  type PushSubscriptionLike,
  type RegisterResult,
  type RemoveResult,
  type Row,
  type WebPushServer,
} from "./webpush";
import { endpointFingerprint } from "./webpush-util";

// Fixture literals copied from internal/platform/testdata/webpush-contract.json (the web-test image has no internal/).
const EP1 = "https://fcm.googleapis.com/fcm/send/fixture-token-0001";
const FP1 = "3d2f8d29d0444eebbae1ab6eabf476fa";
const EP2 = "https://fcm.googleapis.com/fcm/send/fixture-token-0002";
const FP2 = endpointFingerprint(EP2);

const UA_CHROME = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36";
const UA_IPHONE =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
const UA_MACINTOSH = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15";

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function flush(): Promise<void> {
  return new Promise((r) => setTimeout(r, 0));
}

type FakeSub = PushSubscriptionLike & { unsubscribeCalls: number };
function fakeSub(endpoint: string): FakeSub {
  const sub: FakeSub = {
    endpoint,
    unsubscribeCalls: 0,
    toJSON: () => ({ endpoint, keys: { p256dh: "p256dh-fixture", auth: "auth-fixture" } }),
    unsubscribe: () => {
      sub.unsubscribeCalls++;
      return Promise.resolve(true);
    },
  };
  return sub;
}

const ROW_OK: Row = { id: 7, kind: "webpush", label: "Chrome on Linux", fingerprint: FP1, expired: false };
const REC: DeviceRecord = { user: "A", rowId: 7, fingerprint: FP1 };

type Fx = ReturnType<typeof setup>;
function setup(
  init: Partial<{ record: DeviceRecord | null; owner: string | null; ua: string; touch: number; timeoutMs: number }> = {},
) {
  const log = {
    register: [] as Array<Parameters<WebPushServer["register"]>[0]>,
    list: 0,
    writes: [] as DeviceRecord[],
    clears: 0,
    claims: 0,
    getSubscription: 0,
    subscribe: 0,
    requestPermission: 0,
    remove: [] as number[],
    events: [] as string[], // ordered browser/server calls, for ordering assertions
  };
  const s = {
    record: init.record === undefined ? ({ ...REC } as DeviceRecord | null) : init.record,
    owner: init.owner === undefined ? ("A" as string | null) : init.owner,
    failWrite: false,
    failClear: false,
    registerImpl: ((): Promise<RegisterResult> =>
      Promise.resolve({ ok: true, row: { id: 7, kind: "webpush", label: "x", fingerprint: FP2, expired: false } })) as () => Promise<RegisterResult>,
    listImpl: ((): Promise<ListResult> => Promise.resolve({ ok: true, rows: [ROW_OK] })) as () => Promise<ListResult>,
    subs: [] as Array<PushSubscriptionLike | null>, // scripted getSubscription() results, last one repeats
    regImpl: ((): Promise<PushRegistrationLike> => Promise.resolve(reg)) as () => Promise<PushRegistrationLike>,
    created: fakeSub(EP2),
    subscribeImpl: (): Promise<PushSubscriptionLike> => Promise.resolve(s.created),
    requestImpl: (): Promise<NotificationPermission> => Promise.resolve("granted"),
    removeImpl: (): Promise<RemoveResult> => Promise.resolve({ ok: true }),
    keyImpl: (): Promise<KeyResult> => Promise.resolve({ ok: true, publicKey: "AAAA" }),
    clock: 1_000_000,
    standalone: true,
    hasPush: true,
    perm: "granted" as NotificationPermission,
    ua: init.ua ?? UA_CHROME,
    touch: init.touch ?? 0,
  };
  const reg: PushRegistrationLike = {
    pushManager: {
      getSubscription: () => {
        log.getSubscription++;
        const next = s.subs.length > 1 ? s.subs.shift()! : (s.subs[0] ?? null);
        return Promise.resolve(next);
      },
      subscribe: () => {
        log.subscribe++;
        log.events.push("subscribe");
        return s.subscribeImpl();
      },
    },
  };
  const server: WebPushServer = {
    getKey: () => s.keyImpl(),
    list: () => {
      log.list++;
      return s.listImpl();
    },
    register: (b) => {
      log.register.push(b);
      return s.registerImpl();
    },
    remove: (id) => {
      log.remove.push(id);
      return s.removeImpl();
    },
  };
  const store: DeviceStore = {
    read: () => s.record,
    write: (r) => {
      if (s.failWrite) {
        throw new Error("quota");
      }
      log.writes.push(r);
      s.record = r;
    },
    clear: () => {
      if (s.failClear) {
        throw new Error("quota");
      }
      log.clears++;
      s.record = null;
    },
  };
  const owner: OwnerStore = {
    owns: () => s.owner === "A",
    heldByOther: () => s.owner !== null && s.owner !== "A",
    claim: () => {
      log.claims++;
      s.owner = "A";
    },
    release: () => {
      if (s.owner === "A") {
        s.owner = null;
      }
    },
  };
  const env: PushEnv = {
    get userAgent() {
      return s.ua;
    },
    get maxTouchPoints() {
      return s.touch;
    },
    get standalone() {
      return s.standalone;
    },
    get hasPush() {
      return s.hasPush;
    },
    permission: () => s.perm,
    requestPermission: () => {
      log.requestPermission++;
      log.events.push("requestPermission");
      return s.requestImpl();
    },
    registration: () => s.regImpl(),
    now: () => s.clock,
    // Large by default so a loaded host never trips it mid-test; only the "never resolves" case injects a small one.
    registrationTimeoutMs: init.timeoutMs ?? 5000,
  };
  s.subs = [fakeSub(EP1)];
  const wp = createWebPush({ server, store, owner, env, userKey: "A" });
  return { s, log, wp };
}

function mismatch(fx: Fx) {
  fx.s.subs = [fakeSub(EP2)];
}

describe("support", () => {
  it("is ios_tab for an iPhone tab even without PushManager, unsupported without APIs elsewhere", () => {
    const a = setup({ ua: UA_IPHONE });
    a.s.standalone = false;
    a.s.hasPush = false;
    expect(a.wp.support()).toBe("ios_tab");
    const b = setup();
    b.s.hasPush = false;
    expect(b.wp.support()).toBe("unsupported");
  });

  it("treats iPadOS-as-Macintosh with touch points as iOS, and a standalone iOS app with the APIs as supported", () => {
    const a = setup({ ua: UA_MACINTOSH, touch: 5 });
    a.s.standalone = false;
    expect(a.wp.support()).toBe("ios_tab");
    const b = setup({ ua: UA_MACINTOSH, touch: 0 });
    b.s.standalone = false;
    expect(b.wp.support()).toBe("supported");
    const c = setup({ ua: UA_IPHONE });
    expect(c.wp.support()).toBe("supported");
  });
});

describe("localStorage stores", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  it("never reads another account's record and ignores junk", () => {
    const a = localStorageDeviceStore("A");
    const b = localStorageDeviceStore("B");
    a.write({ user: "A", rowId: 3, fingerprint: FP1 });
    expect(a.read()?.rowId).toBe(3);
    expect(b.read()).toBeNull();
    localStorage.setItem(DEVICE_KEY_PREFIX + "B", "{not json");
    expect(b.read()).toBeNull();
    localStorage.setItem(DEVICE_KEY_PREFIX + "B", JSON.stringify({ user: "A", rowId: 3, fingerprint: FP1 }));
    expect(b.read()).toBeNull();
    localStorage.setItem(DEVICE_KEY_PREFIX + "B", JSON.stringify({ user: "B", rowId: "3", fingerprint: FP1 }));
    expect(b.read()).toBeNull();
    a.clear();
    expect(a.read()).toBeNull();
  });

  it("round-trips turnOffPending", () => {
    const a = localStorageDeviceStore("A");
    a.write({ user: "A", rowId: 3, fingerprint: FP1, turnOffPending: true });
    expect(a.read()?.turnOffPending).toBe(true);
  });

  it("reads none and swallows errors when storage throws", () => {
    const orig = Storage.prototype;
    const get = orig.getItem;
    const set = orig.setItem;
    const rem = orig.removeItem;
    const boom = () => {
      throw new Error("blocked");
    };
    orig.getItem = boom;
    orig.setItem = boom;
    orig.removeItem = boom;
    try {
      const d = localStorageDeviceStore("A");
      expect(d.read()).toBeNull();
      d.write({ user: "A", rowId: 1, fingerprint: FP1 });
      d.clear();
      const o = localStorageOwnerStore("A");
      expect(o.owns()).toBe(false);
      expect(o.heldByOther()).toBe(false);
      o.claim();
      o.release();
    } finally {
      orig.getItem = get;
      orig.setItem = set;
      orig.removeItem = rem;
    }
  });

  it("keeps one browser-wide owner marker: owns only for the stored user, release leaves another's", () => {
    const a = localStorageOwnerStore("A");
    const b = localStorageOwnerStore("B");
    expect(a.owns()).toBe(false);
    expect(a.heldByOther()).toBe(false);
    a.claim();
    expect(localStorage.getItem(OWNER_KEY)).toBe("A");
    expect(a.owns()).toBe(true);
    expect(b.owns()).toBe(false);
    expect(b.heldByOther()).toBe(true);
    b.release();
    expect(a.owns()).toBe(true);
    b.claim();
    expect(a.owns()).toBe(false);
    expect(a.heldByOther()).toBe(true);
    b.release();
    expect(localStorage.getItem(OWNER_KEY)).toBeNull();
  });
});

describe("watchReconcile", () => {
  it("runs on focus and on a visible visibilitychange, and unsubscribes", () => {
    const target = new EventTarget();
    let n = 0;
    const off = watchReconcile(target, () => n++);
    target.dispatchEvent(new Event("focus"));
    target.dispatchEvent(new Event("visibilitychange"));
    expect(n).toBe(2);
    off();
    target.dispatchEvent(new Event("focus"));
    expect(n).toBe(2);
  });

  it("skips a visibilitychange while hidden", () => {
    const target = new EventTarget();
    let n = 0;
    watchReconcile(target, () => n++);
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    try {
      target.dispatchEvent(new Event("visibilitychange"));
    } finally {
      Reflect.deleteProperty(document, "visibilityState");
    }
    expect(n).toBe(0);
  });
});

describe("reconcile branches", () => {
  it("(1) returns the unsupported / ios_tab state without touching anything", async () => {
    const fx = setup();
    fx.s.hasPush = false;
    expect(await fx.wp.reconcile([ROW_OK])).toEqual({ s: "unsupported" });
    const ios = setup({ ua: UA_IPHONE });
    ios.s.standalone = false;
    expect(await ios.wp.reconcile([ROW_OK])).toEqual({ s: "ios_tab" });
    expect(ios.log.getSubscription).toBe(0);
  });

  it("(2) no record is none and never registers", async () => {
    const fx = setup({ record: null });
    mismatch(fx);
    expect(await fx.wp.reconcile([ROW_OK])).toEqual({ s: "none" });
    expect(fx.log.register.length).toBe(0);
  });

  it("(3) a missing row clears the record and never re-registers", async () => {
    const fx = setup();
    mismatch(fx);
    expect(await fx.wp.reconcile([{ ...ROW_OK, id: 99 }])).toEqual({ s: "none" });
    expect(await fx.wp.reconcile([{ ...ROW_OK, kind: "discord" }])).toEqual({ s: "none" });
    expect(fx.log.clears).toBe(1);
    expect(fx.s.record).toBeNull();
    expect(fx.log.register.length).toBe(0);
  });

  it("(4) a pending turn off is needs_attention/turn_off_failed", async () => {
    const fx = setup({ record: { ...REC, turnOffPending: true } });
    expect(await fx.wp.reconcile([ROW_OK])).toEqual({ s: "needs_attention", rowId: 7, reason: "turn_off_failed" });
  });

  it("(5) denied permission is needs_attention/denied", async () => {
    const fx = setup();
    fx.s.perm = "denied";
    expect(await fx.wp.reconcile([ROW_OK])).toEqual({ s: "needs_attention", rowId: 7, reason: "denied" });
  });

  it("(6) a gone subscription is subscription_gone with no subscribe call, for granted and default", async () => {
    for (const perm of ["granted", "default"] as const) {
      const fx = setup();
      fx.s.perm = perm;
      fx.s.subs = [null];
      expect(await fx.wp.reconcile([ROW_OK])).toEqual({ s: "needs_attention", rowId: 7, reason: "subscription_gone" });
      expect(fx.log.register.length).toBe(0);
      expect(fx.wp.snapshot()).toEqual({ s: "none" });
    }
  });

  it("(7) a matching fingerprint is on, or expired for an expired row, and refreshes the record", async () => {
    const fx = setup({ record: { ...REC, fingerprint: "stale" } });
    expect(await fx.wp.reconcile([ROW_OK])).toEqual({ s: "on", rowId: 7 });
    expect(fx.s.record?.fingerprint).toBe(FP1);
    expect(await fx.wp.reconcile([{ ...ROW_OK, expired: true }])).toEqual({ s: "expired", rowId: 7 });
    expect(fx.wp.snapshot()).toEqual({ s: "subscribed", endpoint: EP1, fingerprint: FP1 });
    expect(fx.log.register.length).toBe(0);
  });

  it("(8) a fingerprint mismatch re-registers once with replaces and returns reconnected", async () => {
    const fx = setup();
    mismatch(fx);
    expect(await fx.wp.reconcile([ROW_OK])).toEqual({ s: "reconnected", rowId: 7 });
    expect(fx.log.register.length).toBe(1);
    expect(fx.log.register[0]?.replaces).toBe(7);
    expect(fx.log.register[0]?.subscription.endpoint).toBe(EP2);
    expect(fx.log.register[0]?.device).toBe("Chrome on Linux");
    expect(fx.s.record?.fingerprint).toBe(FP2);
    expect(fx.log.claims).toBe(1);
  });

  it("(8) a 404 not_found is reconnect_failed with the record kept and no second register", async () => {
    const fx = setup();
    mismatch(fx);
    fx.s.registerImpl = () => Promise.resolve({ ok: false, kind: "not_found" });
    expect(await fx.wp.reconcile([ROW_OK])).toEqual({ s: "needs_attention", rowId: 7, reason: "reconnect_failed" });
    expect(await fx.wp.reconcile([ROW_OK])).toEqual({ s: "needs_attention", rowId: 7, reason: "reconnect_failed" });
    expect(fx.log.register.length).toBe(1);
    expect(fx.s.record?.rowId).toBe(7);
  });

  it("(8) re-registers only when the owner marker is this user's", async () => {
    const other = setup({ owner: "B" });
    mismatch(other);
    expect(await other.wp.reconcile([ROW_OK])).toEqual({ s: "needs_attention", rowId: 7, reason: "reconnect_failed" });
    const none = setup({ owner: null });
    mismatch(none);
    expect(await none.wp.reconcile([ROW_OK])).toEqual({ s: "needs_attention", rowId: 7, reason: "reconnect_failed" });
    expect(other.log.register.length + none.log.register.length).toBe(0);
    expect(other.s.record?.rowId).toBe(7);
    const mine = setup({ owner: "A" });
    mismatch(mine);
    expect(await mine.wp.reconcile([ROW_OK])).toEqual({ s: "reconnected", rowId: 7 });
    expect(mine.log.register.length).toBe(1);
    expect(mine.s.owner).toBe("A");
  });

  it("a throwing store write or clear never escapes", async () => {
    const fx = setup();
    mismatch(fx);
    fx.s.failWrite = true;
    expect(await fx.wp.reconcile([ROW_OK])).toEqual({ s: "reconnected", rowId: 7 });
    const gone = setup();
    gone.s.failClear = true;
    expect(await gone.wp.reconcile([{ ...ROW_OK, id: 99 }])).toEqual({ s: "none" });
  });
});

describe("bounded registration", () => {
  it("a rejecting registration() resolves to subscription_gone", async () => {
    const fx = setup();
    fx.s.regImpl = () => Promise.reject(new Error("no sw"));
    expect(await fx.wp.reconcile([ROW_OK])).toEqual({ s: "needs_attention", rowId: 7, reason: "subscription_gone" });
  });

  it("a registration() that never resolves resolves to subscription_gone within the timeout", async () => {
    const fx = setup({ timeoutMs: 30 });
    fx.s.regImpl = () => new Promise(() => {});
    expect(await fx.wp.reconcile([ROW_OK])).toEqual({ s: "needs_attention", rowId: 7, reason: "subscription_gone" });
    expect(fx.wp.snapshot()).toEqual({ s: "unknown" });
  });
});

describe("silent register bound", () => {
  const NON_RETRYABLE = [
    "invalid_endpoint",
    "webpush_disabled",
    "session_ended",
    "invalid_subscription",
    "not_webpush",
    "not_found",
    "webpush_limit",
    "too_many_destinations",
  ];
  for (const kind of NON_RETRYABLE) {
    it(`${kind} blocks further silent registers until reload`, async () => {
      const fx = setup();
      mismatch(fx);
      fx.s.registerImpl = () => Promise.resolve({ ok: false, kind });
      expect(await fx.wp.reconcile([ROW_OK])).toEqual({ s: "needs_attention", rowId: 7, reason: "reconnect_failed" });
      fx.s.clock += 10 * 60_000;
      expect(await fx.wp.reconcile([ROW_OK])).toEqual({ s: "needs_attention", rowId: 7, reason: "reconnect_failed" });
      expect(fx.log.register.length).toBe(1);
    });
  }

  it("a retryable failure allows the next silent register no earlier than 60 s later", async () => {
    const fx = setup();
    mismatch(fx);
    fx.s.registerImpl = () => Promise.resolve({ ok: false, kind: "unavailable" });
    await fx.wp.reconcile([ROW_OK]);
    expect(fx.log.register.length).toBe(1);
    fx.s.clock += 30_000;
    expect(await fx.wp.reconcile([ROW_OK])).toEqual({ s: "needs_attention", rowId: 7, reason: "reconnect_failed" });
    expect(fx.log.register.length).toBe(1);
    fx.s.clock += 31_000;
    await fx.wp.reconcile([ROW_OK]);
    expect(fx.log.register.length).toBe(2);
  });
});

describe("concurrency", () => {
  it("two concurrent reconciles make one register call and share the state", async () => {
    const fx = setup();
    mismatch(fx);
    const held = deferred<RegisterResult>();
    fx.s.registerImpl = () => held.promise;
    const a = fx.wp.reconcile([ROW_OK]);
    const b = fx.wp.reconcile([{ ...ROW_OK, fingerprint: FP2 }]);
    await flush();
    held.resolve({ ok: true, row: { id: 7, kind: "webpush", label: "x", fingerprint: FP2 } });
    expect(await a).toEqual({ s: "reconnected", rowId: 7 });
    expect(await b).toEqual({ s: "on", rowId: 7 });
    expect(fx.log.register.length).toBe(1);
  });

  it("a reconcile with rows during a run chains one more run with the latest rows; extra calls share it", async () => {
    const fx = setup();
    const held = deferred<RegisterResult>();
    mismatch(fx);
    fx.s.registerImpl = () => held.promise;
    const a = fx.wp.reconcile([ROW_OK]);
    const b = fx.wp.reconcile([{ ...ROW_OK, id: 99 }]);
    const c = fx.wp.reconcile([{ ...ROW_OK, fingerprint: FP2 }]);
    expect(b === c).toBe(true);
    await flush();
    held.resolve({ ok: true, row: { id: 7, kind: "webpush", label: "x", fingerprint: FP2 } });
    expect(await a).toEqual({ s: "reconnected", rowId: 7 });
    expect(await b).toEqual({ s: "on", rowId: 7 });
    expect(fx.log.register.length).toBe(1);
  });
});

describe("runOperation", () => {
  it("returns the in-flight promise for the same kind (one fn call)", async () => {
    const { wp } = setup();
    const held = deferred<string>();
    let calls = 0;
    const fn = () => {
      calls++;
      return held.promise;
    };
    const a = wp.runOperation("test", fn);
    const b = wp.runOperation("test", fn);
    held.resolve("done");
    expect(await a).toBe("done");
    expect(await b).toBe("done");
    expect(calls).toBe(1);
  });

  it("returns busy for a different kind without calling fn", async () => {
    const { wp } = setup();
    const held = deferred<string>();
    const a = wp.runOperation("test", () => held.promise);
    let calls = 0;
    const r = await wp.runOperation("turnOn", () => {
      calls++;
      return Promise.resolve("x");
    });
    expect(r).toEqual({ ok: false, kind: "busy" });
    expect(calls).toBe(0);
    held.resolve("ok");
    await a;
  });

  it("sets the slot before fn's first await and clears it after success and after failure", async () => {
    const { wp } = setup();
    let busyInside: unknown = null;
    const ok = wp.runOperation("test", async () => {
      busyInside = await wp.runOperation("turnOff", () => Promise.resolve("y"));
      return "fine";
    });
    expect(await ok).toBe("fine");
    expect(busyInside).toEqual({ ok: false, kind: "busy" });
    expect(await wp.runOperation("turnOff", () => Promise.resolve("again"))).toBe("again");

    let rejected = "";
    try {
      await wp.runOperation("test", () => Promise.reject(new Error("boom")));
    } catch (e) {
      rejected = (e as Error).message;
    }
    expect(rejected).toBe("boom");
    expect(await wp.runOperation("turnOff", () => Promise.resolve("after"))).toBe("after");
  });
});

describe("reconcile and operations", () => {
  it("a reconcile called during an operation awaits it, then reads the record it wrote", async () => {
    // A record and a mismatched subscription (owner A): run early, the reconcile would register.
    const fx = setup();
    mismatch(fx);
    const held = deferred<void>();
    const op = fx.wp.runOperation("test", async () => {
      await held.promise;
      fx.s.subs = [fakeSub(EP1)];
    });
    const r = fx.wp.reconcile([ROW_OK]);
    await flush();
    expect(fx.log.register.length).toBe(0);
    expect(fx.log.list).toBe(0);
    held.resolve();
    await op;
    expect(await r).toEqual({ s: "on", rowId: 7 });
    expect(fx.log.register.length).toBe(0);
    expect(fx.log.list).toBe(1);
  });

  it("a reconcile queued behind a first-time registration re-reads the list and keeps the new row", async () => {
    const fx = setup({ record: null });
    fx.s.listImpl = () => Promise.resolve({ ok: true, rows: [{ ...ROW_OK, id: 9 }] });
    const held = deferred<void>();
    const op = fx.wp.runOperation("test", async () => {
      await held.promise;
      fx.s.record = { user: "A", rowId: 9, fingerprint: FP1 };
    });
    const r = fx.wp.reconcile([]); // the argument rows omit the new row
    held.resolve();
    await op;
    expect(await r).toEqual({ s: "on", rowId: 9 });
    expect(fx.s.record?.rowId).toBe(9);
    expect(fx.log.clears).toBe(0);
  });

  for (const kind of ["unavailable", "session_ended"] as const) {
    it(`a list() failure (${kind}) after an operation clears and writes nothing and is not surfaced`, async () => {
      const withRec = setup();
      withRec.s.listImpl = () => Promise.resolve({ ok: false, kind });
      const held = deferred<void>();
      const op = withRec.wp.runOperation("test", () => held.promise);
      const r = withRec.wp.reconcile([ROW_OK]);
      held.resolve();
      await op;
      expect(await r).toEqual({ s: "needs_attention", rowId: 7, reason: "reconnect_failed" });
      expect(withRec.log.writes.length + withRec.log.clears).toBe(0);

      const noRec = setup({ record: null });
      noRec.s.listImpl = () => Promise.resolve({ ok: false, kind });
      const held2 = deferred<void>();
      const op2 = noRec.wp.runOperation("test", () => held2.promise);
      const r2 = noRec.wp.reconcile([]);
      held2.resolve();
      await op2;
      expect(await r2).toEqual({ s: "none" });
    });
  }

  it("a reconcile in progress when an operation starts makes no store call, re-runs once with a fresh list, and callers share the re-run's state", async () => {
    const fx = setup();
    const heldReg = deferred<PushRegistrationLike>();
    fx.s.regImpl = () => heldReg.promise;
    const a = fx.wp.reconcile([ROW_OK]);
    const b = fx.wp.reconcile([{ ...ROW_OK, id: 8 }]); // chained after a with the caller's own rows
    await flush();
    const heldOp = deferred<void>();
    const op = fx.wp.runOperation("test", async () => {
      await heldOp.promise;
      fx.s.record = { user: "A", rowId: 8, fingerprint: FP1 };
    });
    fx.s.listImpl = () => Promise.resolve({ ok: true, rows: [{ ...ROW_OK, id: 8 }] });
    const writesBefore = fx.log.writes.length;
    heldReg.resolve({
      pushManager: { getSubscription: () => Promise.resolve(fakeSub(EP2)), subscribe: () => Promise.reject(new Error("no")) },
    });
    await flush();
    expect(fx.log.register.length).toBe(0);
    expect(fx.log.writes.length).toBe(writesBefore);
    expect(fx.log.clears).toBe(0);
    expect(fx.log.claims).toBe(0);
    expect(fx.log.list).toBe(0);
    fx.s.regImpl = () =>
      Promise.resolve({
        pushManager: { getSubscription: () => Promise.resolve(fakeSub(EP1)), subscribe: () => Promise.reject(new Error("no")) },
      });
    heldOp.resolve();
    await op;
    expect(await a).toEqual({ s: "on", rowId: 8 });
    expect(await b).toEqual({ s: "on", rowId: 8 });
    expect(fx.log.list).toBe(1);
    expect(fx.log.register.length).toBe(0);
  });

  it("a register request already in flight when an operation starts has its result discarded", async () => {
    const fx = setup();
    mismatch(fx);
    const held = deferred<RegisterResult>();
    fx.s.registerImpl = () => held.promise;
    const r = fx.wp.reconcile([ROW_OK]);
    await flush();
    expect(fx.log.register.length).toBe(1);
    const heldOp = deferred<void>();
    const op = fx.wp.runOperation("test", () => heldOp.promise);
    held.resolve({ ok: true, row: { id: 7, kind: "webpush", label: "x", fingerprint: FP2 } });
    await flush();
    expect(fx.log.writes.length).toBe(0);
    expect(fx.log.claims).toBe(0);
    // The re-run converges from the then-current subscription and list: the row now matches.
    fx.s.subs = [fakeSub(EP1)];
    heldOp.resolve();
    await op;
    expect(await r).toEqual({ s: "on", rowId: 7 });
    expect(fx.log.register.length).toBe(1);
    expect(fx.log.claims).toBe(0);
  });
});

const ROWS: Row[] = [ROW_OK];

async function ready(fx: Fx): Promise<void> {
  expect(await fx.wp.prepare()).toEqual({ ok: true });
}

function tracked(fx: Fx, endpoint: string): FakeSub {
  const sub = fakeSub(endpoint);
  const orig = sub.unsubscribe;
  sub.unsubscribe = () => {
    fx.log.events.push("unsubscribe:" + endpoint);
    return orig();
  };
  return sub;
}

function notAllowed(): Promise<never> {
  return Promise.reject(Object.assign(new Error("gesture"), { name: "NotAllowedError" }));
}

describe("prepare", () => {
  it("returns unsupported / ios_tab with no network or registration call", async () => {
    const a = setup();
    a.s.hasPush = false;
    let calls = 0;
    a.s.keyImpl = () => {
      calls++;
      return Promise.resolve({ ok: true, publicKey: "AAAA" });
    };
    a.s.regImpl = () => {
      calls++;
      return Promise.reject(new Error("no"));
    };
    expect(await a.wp.prepare()).toEqual({ ok: false, kind: "unsupported" });
    const b = setup({ ua: UA_IPHONE });
    b.s.standalone = false;
    b.s.keyImpl = a.s.keyImpl;
    expect(await b.wp.prepare()).toEqual({ ok: false, kind: "ios_tab" });
    expect(calls).toBe(0);
  });

  it("maps the relay and the key call to ok / webpush_disabled / webpush_unavailable / session_ended", async () => {
    const cases: Array<[KeyResult, string]> = [
      [{ ok: false, kind: "webpush_disabled" }, "webpush_disabled"],
      [{ ok: false, kind: "unavailable" }, "webpush_unavailable"],
      [{ ok: false, kind: "session_ended" }, "session_ended"],
    ];
    for (const [key, kind] of cases) {
      const fx = setup();
      fx.s.keyImpl = () => Promise.resolve(key);
      expect(await fx.wp.prepare()).toEqual({ ok: false, kind });
    }
    const thrown = setup();
    thrown.s.keyImpl = () => Promise.reject(new Error("net"));
    expect(await thrown.wp.prepare()).toEqual({ ok: false, kind: "webpush_unavailable" });
    const ok = setup();
    expect(await ok.wp.prepare()).toEqual({ ok: true });
    expect(ok.wp.snapshot().s).toBe("subscribed");
  });

  it("returns sw_unavailable when the registration rejects and when it never resolves", async () => {
    const a = setup();
    a.s.regImpl = () => Promise.reject(new Error("no sw"));
    expect(await a.wp.prepare()).toEqual({ ok: false, kind: "sw_unavailable" });
    const b = setup({ timeoutMs: 20 });
    b.s.regImpl = () => new Promise<PushRegistrationLike>(() => {});
    expect(await b.wp.prepare()).toEqual({ ok: false, kind: "sw_unavailable" });
  });

  it("an invalid relayed key is webpush_unavailable with no registration call", async () => {
    const fx = setup();
    let regCalls = 0;
    fx.s.regImpl = () => {
      regCalls++;
      return Promise.reject(new Error("no"));
    };
    fx.s.keyImpl = () => Promise.resolve({ ok: true, publicKey: "%%" });
    expect(await fx.wp.prepare()).toEqual({ ok: false, kind: "webpush_unavailable" });
    expect(regCalls).toBe(0);
  });

  it("a repeated prepare returns the in-flight promise", async () => {
    const fx = setup();
    const held = deferred<KeyResult>();
    fx.s.keyImpl = () => held.promise;
    const a = fx.wp.prepare();
    const b = fx.wp.prepare();
    expect(a === b).toBe(true);
    held.resolve({ ok: true, publicKey: "AAAA" });
    expect(await a).toEqual({ ok: true });
  });
});

describe("turnOn preconditions", () => {
  it("returns sw_unavailable with no prior prepare, with no browser or server call", async () => {
    const fx = setup();
    expect(await fx.wp.turnOn(ROWS)).toEqual({ ok: false, kind: "sw_unavailable" });
    expect(fx.log.events).toEqual([]);
    expect(fx.log.register.length).toBe(0);
  });

  const failing: Array<[string, (fx: Fx) => void]> = [
    ["webpush_disabled", (fx) => (fx.s.keyImpl = () => Promise.resolve({ ok: false, kind: "webpush_disabled" }))],
    ["webpush_unavailable", (fx) => (fx.s.keyImpl = () => Promise.resolve({ ok: false, kind: "unavailable" }))],
    ["session_ended", (fx) => (fx.s.keyImpl = () => Promise.resolve({ ok: false, kind: "session_ended" }))],
    ["unsupported", (fx) => (fx.s.hasPush = false)],
    [
      "ios_tab",
      (fx) => {
        fx.s.ua = UA_IPHONE;
        fx.s.standalone = false;
      },
    ],
    ["sw_unavailable", (fx) => (fx.s.regImpl = () => Promise.reject(new Error("no sw")))],
  ];
  for (const [kind, arrange] of failing) {
    it(`echoes a failed prepare (${kind}) with no browser or server call`, async () => {
      const fx = setup();
      const existing = fakeSub(EP1);
      fx.s.subs = [existing];
      arrange(fx);
      expect((await fx.wp.prepare()).ok).toBe(false);
      expect(await fx.wp.turnOn(ROWS)).toEqual({ ok: false, kind });
      expect(fx.log.events).toEqual([]);
      expect(fx.log.register.length).toBe(0);
      expect(existing.unsubscribeCalls).toBe(0);
    });
  }

  it("a denied permission returns denied first, with no requestPermission, subscribe or unsubscribe", async () => {
    const fx = setup();
    fx.s.subs = [];
    await ready(fx);
    fx.s.perm = "denied";
    expect(await fx.wp.turnOn(ROWS)).toEqual({ ok: false, kind: "denied" });
    expect(fx.log.events).toEqual([]);
  });

  it("a denied permission leaves a pre-existing subscription alone", async () => {
    const fx = setup();
    const existing = fakeSub(EP1);
    fx.s.subs = [existing];
    await ready(fx);
    fx.s.perm = "denied";
    await fx.wp.turnOn(ROWS);
    expect(existing.unsubscribeCalls).toBe(0);
  });

  it("a prepare while a turnOn is in flight is busy and does not overwrite the stored result", async () => {
    const fx = setup();
    fx.s.subs = [];
    await ready(fx);
    const held = deferred<RegisterResult>();
    fx.s.registerImpl = () => held.promise;
    const on = fx.wp.turnOn(ROWS);
    fx.s.keyImpl = () => Promise.resolve({ ok: false, kind: "webpush_disabled" });
    expect(await fx.wp.prepare()).toEqual({ ok: false, kind: "busy" });
    held.resolve({ ok: true, row: { id: 9, kind: "webpush", label: "x", fingerprint: FP2 } });
    expect(await on).toEqual({ ok: true, rowId: 9 });
    expect((await fx.wp.turnOn(ROWS)).ok).toBe(true);
  });

  it("a turnOn during a pending prepare (including a retry after sw_unavailable) is busy", async () => {
    const fx = setup();
    fx.s.regImpl = () => Promise.reject(new Error("no sw"));
    expect(await fx.wp.prepare()).toEqual({ ok: false, kind: "sw_unavailable" });
    const held = deferred<PushRegistrationLike>();
    fx.s.regImpl = () => held.promise;
    const retry = fx.wp.prepare();
    expect(await fx.wp.turnOn(ROWS)).toEqual({ ok: false, kind: "busy" });
    expect(fx.log.events).toEqual([]);
    held.resolve({ pushManager: { getSubscription: () => Promise.resolve(null), subscribe: () => notAllowed() } });
    expect(await retry).toEqual({ ok: true });
  });
});

describe("turnOn gesture", () => {
  it("calls requestPermission before the handler's first await when permission is default", async () => {
    const fx = setup();
    await ready(fx);
    fx.s.perm = "default";
    fx.s.requestImpl = () => {
      fx.s.perm = "granted";
      return Promise.resolve("granted");
    };
    const btn = document.createElement("button");
    let sync: string[] = [];
    let p: Promise<unknown> = Promise.resolve();
    btn.addEventListener("click", () => {
      p = fx.wp.turnOn(ROWS);
      sync = [...fx.log.events];
    });
    btn.dispatchEvent(new Event("click"));
    expect(sync).toEqual(["requestPermission"]);
    await p;
  });

  it("calls subscribe before the first await when permission is granted and there is nothing to unsubscribe", async () => {
    const fx = setup();
    fx.s.subs = [];
    await ready(fx);
    const btn = document.createElement("button");
    let sync: string[] = [];
    let p: Promise<unknown> = Promise.resolve();
    btn.addEventListener("click", () => {
      p = fx.wp.turnOn(ROWS);
      sync = [...fx.log.events];
    });
    btn.dispatchEvent(new Event("click"));
    expect(sync).toEqual(["subscribe"]);
    await p;
  });

  it("a dismissed prompt returns dismissed with no subscribe or unsubscribe, and the next tap prompts again", async () => {
    const fx = setup();
    const existing = fakeSub(EP1);
    fx.s.subs = [existing];
    await ready(fx);
    fx.s.perm = "default";
    fx.s.requestImpl = () => Promise.resolve("default");
    expect(await fx.wp.turnOn(ROWS)).toEqual({ ok: false, kind: "dismissed" });
    expect(fx.log.subscribe).toBe(0);
    expect(existing.unsubscribeCalls).toBe(0);
    const p = fx.wp.turnOn(ROWS);
    expect(fx.log.requestPermission).toBe(2);
    await p;
  });

  it("a prompt answered denied returns denied", async () => {
    const fx = setup();
    await ready(fx);
    fx.s.perm = "default";
    fx.s.requestImpl = () => Promise.resolve("denied");
    expect(await fx.wp.turnOn(ROWS)).toEqual({ ok: false, kind: "denied" });
    expect(fx.log.subscribe).toBe(0);
  });

  it("needs_tap after requestPermission granted, then the next tap subscribes synchronously", async () => {
    const fx = setup();
    fx.s.subs = [];
    await ready(fx);
    fx.s.perm = "default";
    fx.s.requestImpl = () => {
      fx.s.perm = "granted";
      return Promise.resolve("granted");
    };
    fx.s.subscribeImpl = () => notAllowed();
    expect(await fx.wp.turnOn(ROWS)).toEqual({ ok: false, kind: "needs_tap" });
    expect(fx.wp.snapshot().s).toBe("none");
    fx.s.subscribeImpl = () => Promise.resolve(fx.s.created);
    const before = fx.log.subscribe;
    const p = fx.wp.turnOn(ROWS);
    expect(fx.log.subscribe).toBe(before + 1);
    expect((await p).ok).toBe(true);
  });

  it("needs_tap after the unsubscribe of an existing subscription, then the next tap subscribes synchronously", async () => {
    const fx = setup();
    const existing = fakeSub(EP1);
    fx.s.subs = [existing];
    await ready(fx);
    fx.s.subscribeImpl = () => notAllowed();
    expect(await fx.wp.turnOn(ROWS)).toEqual({ ok: false, kind: "needs_tap" });
    expect(existing.unsubscribeCalls).toBe(1);
    expect(fx.wp.snapshot().s).toBe("none");
    fx.s.subscribeImpl = () => Promise.resolve(fx.s.created);
    const before = fx.log.subscribe;
    const p = fx.wp.turnOn(ROWS);
    expect(fx.log.subscribe).toBe(before + 1);
    await p;
  });
});

describe("turnOn register", () => {
  it("unsubscribes the existing subscription, subscribes fresh and registers with replaces", async () => {
    const fx = setup();
    fx.s.subs = [tracked(fx, EP1)];
    await ready(fx);
    fx.s.created = tracked(fx, EP2);
    expect(await fx.wp.turnOn(ROWS)).toEqual({ ok: true, rowId: 7 });
    expect(fx.log.events).toEqual(["unsubscribe:" + EP1, "subscribe"]);
    expect(fx.log.register.length).toBe(1);
    expect(fx.log.register[0]?.replaces).toBe(7);
    expect(fx.log.register[0]?.subscription.endpoint).toBe(EP2);
    expect(fx.log.register[0]?.device).toBe("Chrome on Linux");
    expect(fx.log.claims).toBe(1);
    expect(fx.s.record?.rowId).toBe(7);
    expect(fx.s.record?.fingerprint).toBe(FP2);
    expect(fx.wp.snapshot().s).toBe("subscribed");
  });

  const noKeys: Array<[string, () => { endpoint?: string; keys?: Record<string, string> }]> = [
    ["empty toJSON", () => ({})],
    [
      "throwing toJSON",
      () => {
        throw new Error("toJSON");
      },
    ],
  ];
  for (const [name, toJSON] of noKeys) {
    it(`a created subscription with ${name} is not registered and is unsubscribed once`, async () => {
      const fx = setup();
      await ready(fx);
      fx.s.created.toJSON = toJSON;
      expect(await fx.wp.turnOn(ROWS)).toEqual({ ok: false, kind: "subscribe_failed" });
      expect(fx.log.register.length).toBe(0);
      expect(fx.s.created.unsubscribeCalls).toBe(1);
    });

    it(`reconcile with a mismatched subscription whose ${name} is reconnect_failed with no register`, async () => {
      const fx = setup();
      const other = fakeSub(EP2);
      other.toJSON = toJSON;
      fx.s.subs = [other];
      expect(await fx.wp.reconcile([ROW_OK])).toEqual({ s: "needs_attention", rowId: 7, reason: "reconnect_failed" });
      expect(fx.log.register.length).toBe(0);
    });
  }

  it("a record naming a missing row is cleared and registers without replaces", async () => {
    const fx = setup();
    await ready(fx);
    expect((await fx.wp.turnOn([])).ok).toBe(true);
    expect(fx.log.register[0]?.replaces).toBeUndefined();
    expect(fx.log.clears).toBeGreaterThanOrEqual(1);
  });

  it("a 404 not_found with replaces clears the record and retries once without replaces", async () => {
    const fx = setup();
    await ready(fx);
    let n = 0;
    fx.s.registerImpl = () => {
      n++;
      return Promise.resolve(
        n === 1 ? { ok: false, kind: "not_found" } : { ok: true, row: { id: 12, kind: "webpush", label: "x", fingerprint: FP2 } },
      );
    };
    expect(await fx.wp.turnOn(ROWS)).toEqual({ ok: true, rowId: 12 });
    expect(fx.log.register.length).toBe(2);
    expect(fx.log.register[0]?.replaces).toBe(7);
    expect(fx.log.register[1]?.replaces).toBeUndefined();
    expect(fx.log.register[1]?.subscription.endpoint).toBe(EP2);
    expect(fx.log.subscribe).toBe(1);
    expect(fx.log.clears).toBeGreaterThanOrEqual(1);
    expect(fx.s.created.unsubscribeCalls).toBe(0);
  });

  it("a second not_found is returned and the new subscription is unsubscribed once", async () => {
    const fx = setup();
    await ready(fx);
    fx.s.registerImpl = () => Promise.resolve({ ok: false, kind: "not_found" });
    expect(await fx.wp.turnOn(ROWS)).toEqual({ ok: false, kind: "not_found" });
    expect(fx.log.register.length).toBe(2);
    expect(fx.s.created.unsubscribeCalls).toBe(1);
  });

  it("cleanup after a register failure unsubscribes only the new subscription, and the snapshot ends at none", async () => {
    const fx = setup();
    const old = fakeSub(EP1);
    fx.s.subs = [old];
    await ready(fx);
    fx.s.registerImpl = () => Promise.resolve({ ok: false, kind: "webpush_limit" });
    expect(await fx.wp.turnOn(ROWS)).toEqual({ ok: false, kind: "webpush_limit" });
    expect(old.unsubscribeCalls).toBe(1);
    expect(fx.s.created.unsubscribeCalls).toBe(1);
    expect(fx.wp.snapshot().s).toBe("none");
    const before = fx.log.subscribe;
    const p = fx.wp.turnOn(ROWS);
    expect(fx.log.subscribe).toBe(before + 1);
    await p;
  });

  it("an empty snapshot calls subscribe once, no extra unsubscribe, one register; a register failure unsubscribes the new one once", async () => {
    const fx = setup();
    fx.s.subs = [];
    await ready(fx);
    expect((await fx.wp.turnOn(ROWS)).ok).toBe(true);
    expect(fx.log.subscribe).toBe(1);
    expect(fx.log.register.length).toBe(1);
    expect(fx.s.created.unsubscribeCalls).toBe(0);
    const bad = setup();
    bad.s.subs = [];
    await ready(bad);
    bad.s.registerImpl = () => Promise.resolve({ ok: false, kind: "invalid_endpoint" });
    expect((await bad.wp.turnOn(ROWS)).ok).toBe(false);
    expect(bad.s.created.unsubscribeCalls).toBe(1);
  });

  it("a session_ended answer from register is returned with the same cleanup and no retry", async () => {
    const fx = setup();
    fx.s.subs = [];
    await ready(fx);
    fx.s.registerImpl = () => Promise.resolve({ ok: false, kind: "session_ended" });
    expect(await fx.wp.turnOn(ROWS)).toEqual({ ok: false, kind: "session_ended" });
    expect(fx.log.register.length).toBe(1);
    expect(fx.s.created.unsubscribeCalls).toBe(1);
  });

  it("a failing store.write after a successful register is still ok and leaves no stale turnOffPending record", async () => {
    const fx = setup({ record: { ...REC, turnOffPending: true } });
    await ready(fx);
    fx.s.failWrite = true;
    expect(await fx.wp.turnOn(ROWS)).toEqual({ ok: true, rowId: 7 });
    expect(fx.s.record).toBeNull();
    expect(await fx.wp.reconcile(ROWS)).toEqual({ s: "none" });
  });

  it("a second turnOn during a turnOn returns the same promise: one subscribe, one register", async () => {
    const fx = setup();
    fx.s.subs = [];
    await ready(fx);
    const held = deferred<RegisterResult>();
    fx.s.registerImpl = () => held.promise;
    const a = fx.wp.turnOn(ROWS);
    const b = fx.wp.turnOn(ROWS);
    expect(a === b).toBe(true);
    held.resolve({ ok: true, row: { id: 7, kind: "webpush", label: "x", fingerprint: FP2 } });
    await a;
    expect(fx.log.subscribe).toBe(1);
    expect(fx.log.register.length).toBe(1);
  });

  it("re-reads the list when a reconcile was running at the tap, and follows it for replaces", async () => {
    const fx = setup();
    await ready(fx);
    const held = deferred<PushRegistrationLike>();
    const real = fx.s.regImpl;
    fx.s.regImpl = () => held.promise;
    const r = fx.wp.reconcile(ROWS);
    await flush();
    fx.s.listImpl = () => Promise.resolve({ ok: true, rows: [] });
    expect((await fx.wp.turnOn(ROWS)).ok).toBe(true);
    expect(fx.log.list).toBeGreaterThanOrEqual(1);
    expect(fx.log.register[0]?.replaces).toBeUndefined();
    fx.s.listImpl = () => Promise.resolve({ ok: true, rows: [{ ...ROW_OK, fingerprint: FP2 }] });
    fx.s.subs = [fakeSub(EP2)];
    held.resolve(await real());
    expect(await r).toEqual({ s: "on", rowId: 7 });
  });

  it("a successful turnOn makes user B's claim turn A's later mismatch into reconnect_failed", async () => {
    const fx = setup({ owner: null });
    fx.s.subs = [];
    await ready(fx);
    await fx.wp.turnOn(ROWS);
    expect(fx.s.owner).toBe("A");
    fx.s.owner = "B";
    fx.s.subs = [fakeSub(EP1)];
    expect(await fx.wp.reconcile([{ ...ROW_OK, fingerprint: FP2 }])).toEqual({
      s: "needs_attention",
      rowId: 7,
      reason: "reconnect_failed",
    });
  });
});

describe("turnOn subscribe failures", () => {
  it("a non-NotAllowedError subscribe rejection is subscribe_failed and the snapshot is re-read", async () => {
    const fx = setup();
    fx.s.subs = [];
    await ready(fx);
    fx.s.subscribeImpl = () => Promise.reject(new Error("boom"));
    expect(await fx.wp.turnOn(ROWS)).toEqual({ ok: false, kind: "subscribe_failed" });
    expect(fx.wp.snapshot().s).toBe("none");
    expect(fx.log.register.length).toBe(0);
  });

  it("an unsubscribe that throws or resolves false is subscribe_failed, with the snapshot re-read from the browser", async () => {
    for (const how of ["throw", "false"]) {
      const fx = setup();
      const existing = fakeSub(EP1);
      existing.unsubscribe = () => (how === "throw" ? Promise.reject(new Error("x")) : Promise.resolve(false));
      fx.s.subs = [existing];
      await ready(fx);
      expect(await fx.wp.turnOn(ROWS)).toEqual({ ok: false, kind: "subscribe_failed" });
      expect(fx.log.subscribe).toBe(0);
      expect(fx.wp.snapshot().s).toBe("subscribed");
    }
  });

  it("a getSubscription rejection while re-reading clears the snapshot", async () => {
    const fx = setup();
    await ready(fx);
    expect(fx.wp.snapshot().s).toBe("subscribed");
    fx.s.subscribeImpl = () => Promise.reject(new Error("boom"));
    const reg = await fx.s.regImpl();
    reg.pushManager.getSubscription = () => Promise.reject(new Error("read"));
    expect(await fx.wp.turnOn(ROWS)).toEqual({ ok: false, kind: "subscribe_failed" });
    expect(fx.wp.snapshot().s).toBe("none");
  });
});

describe("turnOn with an unknown snapshot", () => {
  it("fails closed with subscribe_failed: no subscribe, no register, nothing cleared", async () => {
    const fx = setup({ timeoutMs: 20 });
    await ready(fx);
    const reg = await fx.s.regImpl();
    reg.pushManager.getSubscription = () => new Promise<PushSubscriptionLike | null>(() => {});
    await fx.wp.reconcile(ROWS);
    expect(fx.wp.snapshot().s).toBe("unknown");
    const clears = fx.log.clears;
    expect(await fx.wp.turnOn(ROWS)).toEqual({ ok: false, kind: "subscribe_failed" });
    expect(fx.log.subscribe).toBe(0);
    expect(fx.log.requestPermission).toBe(0);
    expect(fx.log.register.length).toBe(0);
    expect(fx.log.clears).toBe(clears);
  });
});

describe("snapshot refresh", () => {
  it("turnOn, turnOff, turnOn with no second prepare subscribes synchronously the third time", async () => {
    const fx = setup();
    fx.s.subs = [];
    await ready(fx);
    expect((await fx.wp.turnOn(ROWS)).ok).toBe(true);
    fx.s.subs = [fx.s.created];
    expect((await fx.wp.turnOff()).ok).toBe(true);
    expect(fx.wp.snapshot().s).toBe("none");
    fx.s.subs = [];
    fx.s.created = fakeSub(EP2);
    const before = fx.log.subscribe;
    const p = fx.wp.turnOn(ROWS);
    expect(fx.log.subscribe).toBe(before + 1);
    expect((await p).ok).toBe(true);
  });

  it("retryUnsubscribe and a reconcile that reads getSubscription leave the snapshot matching the browser", async () => {
    const fx = setup();
    await ready(fx);
    expect(fx.wp.snapshot().s).toBe("subscribed");
    expect(await fx.wp.retryUnsubscribe()).toEqual({ ok: true });
    expect(fx.wp.snapshot().s).toBe("none");
    fx.s.subs = [fakeSub(EP1)];
    fx.s.record = REC;
    await fx.wp.reconcile(ROWS);
    expect(fx.wp.snapshot().s).toBe("subscribed");
  });
});

describe("turnOff", () => {
  it("with no record skips the server, unsubscribes, releases the marker and returns ok", async () => {
    const fx = setup({ record: null });
    const sub = fakeSub(EP1);
    fx.s.subs = [sub];
    expect(await fx.wp.turnOff()).toEqual({ ok: true });
    expect(fx.log.remove.length).toBe(0);
    expect(sub.unsubscribeCalls).toBe(1);
    expect(fx.s.owner).toBeNull();
  });

  it("deletes on the server first, then clears the record, unsubscribes and releases the marker", async () => {
    const fx = setup();
    const sub = tracked(fx, EP1);
    fx.s.subs = [sub];
    fx.s.removeImpl = () => {
      fx.log.events.push("remove");
      expect(fx.s.record?.turnOffPending).toBe(true);
      return Promise.resolve({ ok: true });
    };
    expect(await fx.wp.turnOff()).toEqual({ ok: true });
    expect(fx.log.remove).toEqual([7]);
    expect(fx.log.events).toEqual(["remove", "unsubscribe:" + EP1]);
    expect(fx.s.record).toBeNull();
    expect(fx.s.owner).toBeNull();
  });

  it("a failed delete keeps the record and the row, does not unsubscribe, and reconcile says turn_off_failed", async () => {
    const fx = setup();
    const sub = fakeSub(EP1);
    fx.s.subs = [sub];
    fx.s.removeImpl = () => Promise.resolve({ ok: false, kind: "notify_unavailable" });
    expect(await fx.wp.turnOff()).toEqual({ ok: false, kind: "delete_failed" });
    expect(sub.unsubscribeCalls).toBe(0);
    expect(fx.s.record?.turnOffPending).toBe(true);
    expect(await fx.wp.reconcile(ROWS)).toEqual({ s: "needs_attention", rowId: 7, reason: "turn_off_failed" });
  });

  it("a 404 not_found counts as success", async () => {
    const fx = setup();
    const sub = fakeSub(EP1);
    fx.s.subs = [sub];
    fx.s.removeImpl = () => Promise.resolve({ ok: false, kind: "not_found" });
    expect(await fx.wp.turnOff()).toEqual({ ok: true });
    expect(fx.s.record).toBeNull();
    expect(sub.unsubscribeCalls).toBe(1);
    expect(fx.s.owner).toBeNull();
  });

  it("a 409 destination_changed deletes nothing, does not unsubscribe and clears turnOffPending", async () => {
    const fx = setup();
    const sub = fakeSub(EP1);
    fx.s.subs = [sub];
    fx.s.removeImpl = () => Promise.resolve({ ok: false, kind: "destination_changed" });
    expect(await fx.wp.turnOff()).toEqual({ ok: false, kind: "destination_changed" });
    expect(sub.unsubscribeCalls).toBe(0);
    expect(fx.s.record).toEqual(REC);
  });

  it("a destination_changed followed by a failing write-back leaves turn_off_failed for the next reconcile", async () => {
    const fx = setup();
    fx.s.removeImpl = () => {
      fx.s.failWrite = true;
      return Promise.resolve({ ok: false, kind: "destination_changed" });
    };
    expect(await fx.wp.turnOff()).toEqual({ ok: false, kind: "destination_changed" });
    expect(await fx.wp.reconcile(ROWS)).toEqual({ s: "needs_attention", rowId: 7, reason: "turn_off_failed" });
  });

  it("a session_ended answer is returned with the record and row kept", async () => {
    const fx = setup();
    fx.s.removeImpl = () => Promise.resolve({ ok: false, kind: "session_ended" });
    expect(await fx.wp.turnOff()).toEqual({ ok: false, kind: "session_ended" });
    expect(fx.s.record?.turnOffPending).toBe(true);
  });

  it("a failing store.write of turnOffPending still proceeds to remove", async () => {
    const fx = setup();
    fx.s.failWrite = true;
    expect(await fx.wp.turnOff()).toEqual({ ok: true });
    expect(fx.log.remove).toEqual([7]);
  });

  it("a failed unsubscribe after a successful delete is unsubscribe_failed; retryUnsubscribe makes no server call", async () => {
    const fx = setup();
    const sub = fakeSub(EP1);
    sub.unsubscribe = () => Promise.resolve(false);
    fx.s.subs = [sub];
    expect(await fx.wp.turnOff()).toEqual({ ok: false, kind: "unsubscribe_failed" });
    expect(fx.s.record?.turnOffPending).toBe(true);
    fx.s.subs = [fakeSub(EP1)];
    const removes = fx.log.remove.length;
    expect(await fx.wp.retryUnsubscribe()).toEqual({ ok: true });
    expect(fx.s.record).toBeNull();
    expect(fx.log.remove.length).toBe(removes);
    expect(fx.log.list).toBe(0);
    expect(fx.s.owner).toBeNull();
  });

  it("after a failed unsubscribe a reload-time reconcile with the row gone still says turn_off_failed", async () => {
    const fx = setup();
    const sub = fakeSub(EP1);
    sub.unsubscribe = () => Promise.resolve(false);
    fx.s.subs = [sub];
    expect(await fx.wp.turnOff()).toEqual({ ok: false, kind: "unsubscribe_failed" });
    expect(await fx.wp.reconcile([])).toEqual({ s: "needs_attention", rowId: 7, reason: "turn_off_failed" });
    expect(fx.s.record?.turnOffPending).toBe(true);
  });

  it("a registration rejected after a successful delete is unsubscribe_failed, and so is retryUnsubscribe", async () => {
    const fx = setup();
    fx.s.regImpl = () => Promise.reject(new Error("no sw"));
    expect(await fx.wp.turnOff()).toEqual({ ok: false, kind: "unsubscribe_failed" });
    expect(fx.log.remove).toEqual([7]);
    expect(await fx.wp.retryUnsubscribe()).toEqual({ ok: false, kind: "unsubscribe_failed" });
  });

  it("a registration that never resolves after a successful delete is unsubscribe_failed, and so is retryUnsubscribe", async () => {
    const fx = setup({ timeoutMs: 20 });
    fx.s.regImpl = () => new Promise<PushRegistrationLike>(() => {});
    expect(await fx.wp.turnOff()).toEqual({ ok: false, kind: "unsubscribe_failed" });
    expect(await fx.wp.retryUnsubscribe()).toEqual({ ok: false, kind: "unsubscribe_failed" });
  });

  it("with the marker naming another user, turnOff and retryUnsubscribe never unsubscribe the browser subscription", async () => {
    const withRecord = setup({ owner: "B" });
    const a = fakeSub(EP1);
    withRecord.s.subs = [a];
    expect(await withRecord.wp.turnOff()).toEqual({ ok: true });
    expect(withRecord.log.remove).toEqual([7]);
    expect(withRecord.s.record).toBeNull();
    expect(a.unsubscribeCalls).toBe(0);
    expect(withRecord.s.owner).toBe("B");
    const noRecord = setup({ owner: "B", record: null });
    const b = fakeSub(EP1);
    noRecord.s.subs = [b];
    expect(await noRecord.wp.turnOff()).toEqual({ ok: true });
    expect(noRecord.log.remove.length).toBe(0);
    expect(b.unsubscribeCalls).toBe(0);
    expect(noRecord.s.owner).toBe("B");
    expect(await noRecord.wp.retryUnsubscribe()).toEqual({ ok: true });
    expect(b.unsubscribeCalls).toBe(0);
  });

  it("with no marker the browser subscription is unsubscribed exactly once", async () => {
    const fx = setup({ owner: null });
    const sub = fakeSub(EP1);
    fx.s.subs = [sub];
    expect(await fx.wp.turnOff()).toEqual({ ok: true });
    expect(sub.unsubscribeCalls).toBe(1);
  });

  it("forgetRow clears the record only when it names that row", () => {
    const fx = setup();
    fx.wp.forgetRow(99);
    expect(fx.s.record).not.toBeNull();
    fx.wp.forgetRow(7);
    expect(fx.s.record).toBeNull();
  });
});

describe("operation exclusion", () => {
  it("turnOff, retryUnsubscribe and prepare during a turnOn are busy with no call", async () => {
    const fx = setup();
    fx.s.subs = [];
    await ready(fx);
    const held = deferred<RegisterResult>();
    fx.s.registerImpl = () => held.promise;
    const on = fx.wp.turnOn(ROWS);
    await flush();
    expect(await fx.wp.turnOff()).toEqual({ ok: false, kind: "busy" });
    expect(await fx.wp.retryUnsubscribe()).toEqual({ ok: false, kind: "busy" });
    expect(await fx.wp.prepare()).toEqual({ ok: false, kind: "busy" });
    expect(fx.log.remove.length).toBe(0);
    held.resolve({ ok: true, row: { id: 7, kind: "webpush", label: "x", fingerprint: FP2 } });
    await on;
  });

  it("a turnOn or retryUnsubscribe during a turnOff is busy and a repeated turnOff returns the in-flight promise", async () => {
    const fx = setup();
    await ready(fx);
    const held = deferred<RemoveResult>();
    fx.s.removeImpl = () => held.promise;
    const a = fx.wp.turnOff();
    const b = fx.wp.turnOff();
    expect(a === b).toBe(true);
    expect(await fx.wp.turnOn(ROWS)).toEqual({ ok: false, kind: "busy" });
    expect(await fx.wp.retryUnsubscribe()).toEqual({ ok: false, kind: "busy" });
    expect(fx.log.subscribe).toBe(0);
    held.resolve({ ok: true });
    await a;
    expect(fx.log.remove.length).toBe(1);
  });

  it("a turnOn or turnOff during a retryUnsubscribe is busy", async () => {
    const fx = setup();
    await ready(fx);
    const held = deferred<PushRegistrationLike>();
    const real = fx.s.regImpl;
    fx.s.regImpl = () => held.promise;
    const r = fx.wp.retryUnsubscribe();
    expect(await fx.wp.turnOn(ROWS)).toEqual({ ok: false, kind: "busy" });
    expect(await fx.wp.turnOff()).toEqual({ ok: false, kind: "busy" });
    expect(fx.log.subscribe).toBe(0);
    expect(fx.log.remove.length).toBe(0);
    held.resolve(await real());
    expect(await r).toEqual({ ok: true });
  });

  it("a reconcile during a turnOn makes no register call until it settles", async () => {
    const fx = setup();
    fx.s.subs = [];
    await ready(fx);
    const held = deferred<RegisterResult>();
    fx.s.registerImpl = () => held.promise;
    const on = fx.wp.turnOn(ROWS);
    await flush();
    const rec = fx.wp.reconcile(ROWS);
    await flush();
    expect(fx.log.register.length).toBe(1);
    held.resolve({ ok: true, row: { id: 7, kind: "webpush", label: "x", fingerprint: FP2 } });
    await on;
    fx.s.listImpl = () => Promise.resolve({ ok: true, rows: [{ ...ROW_OK, fingerprint: FP2 }] });
    fx.s.subs = [fakeSub(EP2)];
    expect(await rec).toEqual({ s: "on", rowId: 7 });
    expect(fx.log.register.length).toBe(1);
  });
});

describe("localStorageOwnerStore heldByOther", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  it("is true for another user's marker and false for the own, a missing one and throwing storage", () => {
    const a = localStorageOwnerStore("A");
    expect(a.heldByOther()).toBe(false);
    localStorage.setItem(OWNER_KEY, "B");
    expect(a.heldByOther()).toBe(true);
    localStorage.setItem(OWNER_KEY, "A");
    expect(a.heldByOther()).toBe(false);
    const spy = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    try {
      expect(a.heldByOther()).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });
});
