// Browser web push: what this browser can do, which saved destination is this device, what state it is in, and the
// operations that turn it on or off (prepare, turn on, turn off, retry unsubscribe). App-agnostic: imports only ./webpush-util, names no app, and talks to the server and the browser only through the
// interfaces below (an app supplies a thin adapter). Operations that change the device go through `runOperation`, the
// one owner of the single-flight slot.

import { base64UrlToBytes, deviceLabel, endpointFingerprint } from "./webpush-util";

export type RegistrationBody = {
  subscription: { endpoint: string; keys: { p256dh: string; auth: string } };
  device: string;
  replaces?: number;
};

// The shape of a destination row that `reconcile` reads.
export type Row = { id: number; kind: string; label: string; fingerprint?: string; expired?: boolean };

export type KeyResult =
  | { ok: true; publicKey: string }
  | { ok: false; kind: "webpush_disabled" | "unavailable" | "session_ended" };
export type ListResult = { ok: true; rows: Row[] } | { ok: false; kind: "unavailable" | "session_ended" };
export type RegisterResult = { ok: true; row: Row } | { ok: false; kind: string };
export type RemoveResult = { ok: true } | { ok: false; kind: string };

export interface WebPushServer {
  getKey(): Promise<KeyResult>;
  list(): Promise<ListResult>;
  register(b: RegistrationBody): Promise<RegisterResult>;
  remove(id: number): Promise<RemoveResult>;
}

export type DeviceRecord = { user: string; rowId: number; fingerprint: string; turnOffPending?: true };

export interface DeviceStore {
  read(): DeviceRecord | null;
  write(r: DeviceRecord): void;
  clear(): void;
}

// A browser-wide marker of which user's subscription this browser currently holds.
export interface OwnerStore {
  owns(): boolean;
  heldByOther(): boolean;
  claim(): void;
  release(): void;
}

export interface PushSubscriptionLike {
  endpoint: string;
  toJSON(): { endpoint?: string; keys?: Record<string, string> };
  unsubscribe(): Promise<boolean>;
}

export interface PushRegistrationLike {
  pushManager: {
    getSubscription(): Promise<PushSubscriptionLike | null>;
    subscribe(options: { userVisibleOnly: boolean; applicationServerKey: BufferSource }): Promise<PushSubscriptionLike>;
  };
}

export interface PushEnv {
  userAgent: string;
  maxTouchPoints: number;
  standalone: boolean;
  hasPush: boolean;
  permission(): NotificationPermission;
  requestPermission(): Promise<NotificationPermission>;
  // Registers the service worker itself (idempotent) and resolves once it is ready.
  registration(): Promise<PushRegistrationLike>;
  now(): number;
  registrationTimeoutMs: number;
}

export type Support = "supported" | "ios_tab" | "unsupported";

export type NeedsAttentionReason = "denied" | "subscription_gone" | "turn_off_failed" | "reconnect_failed";
export type DeviceState =
  | { s: "ios_tab" }
  | { s: "unsupported" }
  | { s: "none" }
  | { s: "on"; rowId: number }
  | { s: "expired"; rowId: number }
  | { s: "needs_attention"; rowId: number; reason: NeedsAttentionReason }
  | { s: "reconnected"; rowId: number };

export type OperationKind = "prepare" | "turnOn" | "turnOff" | "retryUnsubscribe" | "test";

// What the module last saw of the browser's subscription (set by every getSubscription() read and by the
// turn-on operation): unknown until read.
export type SubscriptionSnapshot = { s: "unknown" } | { s: "none" } | { s: "subscribed"; endpoint: string; fingerprint: string };

export type Busy = { ok: false; kind: "busy" };
export type PrepareResult =
  | { ok: true }
  | {
      ok: false;
      kind: "webpush_disabled" | "webpush_unavailable" | "session_ended" | "sw_unavailable" | "unsupported" | "ios_tab" | "busy";
    };
// Failure kinds: the permission and browser kinds below plus the register server kinds, passed through.
export type TurnOnResult = { ok: true; rowId: number } | { ok: false; kind: string };
export type TurnOffResult = { ok: true } | { ok: false; kind: string };

export type WebPush = {
  support(): Support;
  // Run before any tap: resolves the registration, the key and the current subscription so `turnOn` can act synchronously.
  prepare(): Promise<PrepareResult>;
  // Called directly from the click handler: the first permission or subscribe call happens before any await.
  turnOn(rows: Row[]): Promise<TurnOnResult>;
  turnOff(): Promise<TurnOffResult>;
  retryUnsubscribe(): Promise<TurnOffResult>;
  // Clears the device record when it names this row (after a successful Remove of this device's row).
  forgetRow(id: number): void;
  reconcile(rows: Row[]): Promise<DeviceState>;
  // Internal: the single-flight slot the operations go through (exposed for the operations and for tests).
  runOperation<T>(kind: OperationKind, fn: () => Promise<T>): Promise<T | { ok: false; kind: "busy" }>;
  snapshot(): SubscriptionSnapshot;
};

export const DEVICE_KEY_PREFIX = "webpush-device:";
export const OWNER_KEY = "webpush-owner";

// A failure of one of these kinds is deterministic for the same subscription: no further silent register this page.
const NON_RETRYABLE = new Set([
  "webpush_disabled",
  "invalid_endpoint",
  "session_ended",
  "invalid_subscription",
  "not_webpush",
  "not_found",
  "webpush_limit",
  "too_many_destinations",
]);
const SILENT_RETRY_MS = 60_000;

const ABORTED = Symbol("aborted");

function noop(): void {}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function localStorageDeviceStore(userKey: string): DeviceStore {
  const key = DEVICE_KEY_PREFIX + userKey;
  return {
    read() {
      try {
        const raw = localStorage.getItem(key);
        if (raw === null) {
          return null;
        }
        const v: unknown = JSON.parse(raw);
        if (
          !isRecord(v) ||
          v.user !== userKey ||
          typeof v.rowId !== "number" ||
          !Number.isInteger(v.rowId) ||
          typeof v.fingerprint !== "string" ||
          (v.turnOffPending !== undefined && v.turnOffPending !== true)
        ) {
          return null;
        }
        const rec: DeviceRecord = { user: userKey, rowId: v.rowId, fingerprint: v.fingerprint };
        if (v.turnOffPending === true) {
          rec.turnOffPending = true;
        }
        return rec;
      } catch {
        return null;
      }
    },
    write(r) {
      try {
        localStorage.setItem(key, JSON.stringify(r));
      } catch {
        // best effort
      }
    },
    clear() {
      try {
        localStorage.removeItem(key);
      } catch {
        // best effort
      }
    },
  };
}

export function localStorageOwnerStore(userKey: string): OwnerStore {
  function stored(): string {
    try {
      return localStorage.getItem(OWNER_KEY) ?? "";
    } catch {
      return "";
    }
  }
  return {
    owns: () => userKey !== "" && stored() === userKey,
    heldByOther: () => {
      const v = stored();
      return v !== "" && v !== userKey;
    },
    claim() {
      try {
        localStorage.setItem(OWNER_KEY, userKey);
      } catch {
        // best effort
      }
    },
    release() {
      try {
        if (localStorage.getItem(OWNER_KEY) === userKey) {
          localStorage.removeItem(OWNER_KEY);
        }
      } catch {
        // best effort
      }
    },
  };
}

// Calls `run` on window focus and when the page becomes visible; returns the unsubscribe.
export function watchReconcile(
  target: Pick<EventTarget, "addEventListener" | "removeEventListener">,
  run: () => void,
): () => void {
  const onFocus = () => run();
  const onVisibility = () => {
    if (typeof document === "undefined" || document.visibilityState !== "hidden") {
      run();
    }
  };
  target.addEventListener("focus", onFocus);
  target.addEventListener("visibilitychange", onVisibility);
  return () => {
    target.removeEventListener("focus", onFocus);
    target.removeEventListener("visibilitychange", onVisibility);
  };
}

type Slot = { kind: OperationKind; promise: Promise<unknown> };

function call<T>(f: () => Promise<T>): Promise<T> {
  try {
    return f();
  } catch (e) {
    return Promise.reject(e);
  }
}

function isNotAllowed(e: unknown): boolean {
  return typeof e === "object" && e !== null && (e as { name?: unknown }).name === "NotAllowedError";
}

// Runs `f`, returning `fallback` when it throws: a storage or marker failure never escapes the module.
function swallow<T>(f: () => T, fallback: T): T {
  try {
    return f();
  } catch {
    return fallback;
  }
}

export function createWebPush(deps: {
  server: WebPushServer;
  store: DeviceStore;
  owner: OwnerStore;
  env: PushEnv;
  // The key the device record is stored under (the signed-in person's tag).
  userKey: string;
}): WebPush {
  const { server, store, owner, env, userKey } = deps;

  let slot: Slot | null = null;
  let opGen = 0; // bumped whenever an operation starts: a reconcile that sees it change stops writing
  let snap: SubscriptionSnapshot = { s: "unknown" };
  let snapSub: PushSubscriptionLike | null = null; // the subscription object behind `snap`, for the up-front unsubscribe
  let lastPrepare: PrepareResult | null = null;
  let prepared: { reg: PushRegistrationLike; key: Uint8Array<ArrayBuffer> } | null = null;

  function setSnap(s: SubscriptionSnapshot, sub: PushSubscriptionLike | null): void {
    snap = s;
    snapSub = sub;
  }
  function setSnapFromSub(sub: PushSubscriptionLike | null): void {
    if (sub === null) {
      setSnap({ s: "none" }, null);
      return;
    }
    setSnap({ s: "subscribed", endpoint: sub.endpoint, fingerprint: endpointFingerprint(sub.endpoint) }, sub);
  }
  let silentBlocked = false;
  let silentRetryAt = 0;
  let inflightReconcile: Promise<DeviceState> | null = null;
  let chainedReconcile: Promise<DeviceState> | null = null;
  let chainedRows: Row[] = [];

  function support(): Support {
    const ua = env.userAgent;
    const ios = /iPhone|iPad|iPod/.test(ua) || (ua.includes("Macintosh") && env.maxTouchPoints > 1);
    if (ios && !env.standalone) {
      return "ios_tab";
    }
    return env.hasPush ? "supported" : "unsupported";
  }

  const safeRead = (): DeviceRecord | null => swallow(() => store.read(), null);
  const safeWrite = (r: DeviceRecord): void => swallow(() => store.write(r), undefined);
  const safeClear = (): void => swallow(() => store.clear(), undefined);
  const safeOwns = (): boolean => swallow(() => owner.owns(), false);
  const safeClaim = (): void => swallow(() => owner.claim(), undefined);
  // Fail closed: never unsubscribe a subscription that might be another account's.
  const heldByOther = (): boolean => swallow(() => owner.heldByOther(), true);
  const release = (): void => swallow(() => owner.release(), undefined);

  // Resolves to the promise's value, or null on rejection or when it does not settle within the registration timeout.
  async function bounded<T>(make: () => Promise<T>): Promise<T | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), env.registrationTimeoutMs);
    });
    try {
      return await Promise.race([make().catch(() => null), timeout]);
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  // The browser's current subscription wrapped in an object, or null when it could not be read in time.
  function readSubscription(reg: PushRegistrationLike): Promise<{ v: PushSubscriptionLike | null } | null> {
    return bounded(() => reg.pushManager.getSubscription().then((v) => ({ v })));
  }

  // `fn` runs synchronously (the first gesture-gated call must happen before any await); the slot is taken before it.
  function runOperation<T>(kind: OperationKind, fn: () => Promise<T>): Promise<T | { ok: false; kind: "busy" }> {
    if (slot !== null) {
      if (slot.kind === kind) {
        return slot.promise as Promise<T>;
      }
      return Promise.resolve({ ok: false, kind: "busy" });
    }
    const mine: Slot = { kind, promise: Promise.resolve() };
    slot = mine;
    opGen++;
    const promise = (async () => fn())().finally(() => {
      if (slot === mine) {
        slot = null;
      }
    });
    mine.promise = promise;
    return promise;
  }

  async function attempt(given: Row[] | null, gen: number): Promise<DeviceState | typeof ABORTED> {
    const stale = () => opGen !== gen;

    const sup = support();
    if (sup !== "supported") {
      return { s: sup };
    }
    const rec = safeRead();
    if (rec === null) {
      return { s: "none" };
    }
    let rows = given;
    if (rows === null) {
      let listed: ListResult;
      try {
        listed = await server.list();
      } catch {
        listed = { ok: false, kind: "unavailable" };
      }
      if (stale()) {
        return ABORTED;
      }
      if (!listed.ok) {
        return { s: "needs_attention", rowId: rec.rowId, reason: "reconnect_failed" };
      }
      rows = listed.rows;
    }
    const row = rows.find((r) => r.kind === "webpush" && r.id === rec.rowId);
    if (rec.turnOffPending === true) {
      return { s: "needs_attention", rowId: rec.rowId, reason: "turn_off_failed" };
    }
    if (row === undefined) {
      safeClear();
      return { s: "none" };
    }
    if (env.permission() === "denied") {
      return { s: "needs_attention", rowId: rec.rowId, reason: "denied" };
    }

    const gone: DeviceState = { s: "needs_attention", rowId: rec.rowId, reason: "subscription_gone" };
    const reg = await bounded(() => env.registration());
    if (stale()) {
      return ABORTED;
    }
    if (reg === null) {
      return gone;
    }
    const read = await readSubscription(reg);
    if (stale()) {
      return ABORTED;
    }
    const sub = read === null ? null : read.v;
    if (sub === null) {
      // No subscription (or one that could not be read in time): never subscribe from here.
      setSnap(read === null ? { s: "unknown" } : { s: "none" }, null);
      return gone;
    }
    const fingerprint = endpointFingerprint(sub.endpoint);
    setSnapFromSub(sub);

    if (fingerprint === row.fingerprint) {
      if (rec.fingerprint !== fingerprint) {
        safeWrite({ ...rec, fingerprint });
      }
      return row.expired === true ? { s: "expired", rowId: rec.rowId } : { s: "on", rowId: rec.rowId };
    }

    // Fingerprints differ: re-register silently, only for a subscription marked as this user's.
    const failed: DeviceState = { s: "needs_attention", rowId: rec.rowId, reason: "reconnect_failed" };
    if (!safeOwns() || silentBlocked || env.now() < silentRetryAt) {
      return failed;
    }
    let json: ReturnType<PushSubscriptionLike["toJSON"]> = {};
    try {
      json = sub.toJSON();
    } catch {
      // treated as missing keys below
    }
    const p256dh = json.keys?.p256dh;
    const auth = json.keys?.auth;
    if (typeof p256dh !== "string" || typeof auth !== "string") {
      return failed;
    }
    let res: RegisterResult;
    try {
      res = await server.register({
        subscription: { endpoint: sub.endpoint, keys: { p256dh, auth } },
        device: deviceLabel(env.userAgent, env.maxTouchPoints),
        replaces: rec.rowId,
      });
    } catch {
      res = { ok: false, kind: "unavailable" };
    }
    if (stale()) {
      return ABORTED; // the request cannot be cancelled; its result is discarded and the re-run converges
    }
    if (!res.ok) {
      if (NON_RETRYABLE.has(res.kind)) {
        silentBlocked = true;
      } else {
        silentRetryAt = env.now() + SILENT_RETRY_MS;
      }
      return failed;
    }
    silentRetryAt = 0;
    safeWrite({
      user: rec.user,
      rowId: res.row.id,
      fingerprint: res.row.fingerprint ?? fingerprint,
    });
    safeClaim();
    setSnap({ s: "subscribed", endpoint: sub.endpoint, fingerprint }, sub);
    return { s: "reconnected", rowId: res.row.id };
  }

  async function runReconcile(rows: Row[]): Promise<DeviceState> {
    let given: Row[] | null = rows;
    for (;;) {
      while (slot !== null) {
        await slot.promise.catch(noop);
        given = null; // the rows were read before the operation: re-read the list
      }
      const r = await attempt(given, opGen);
      if (r !== ABORTED) {
        return r;
      }
      given = null;
    }
  }

  function startReconcile(rows: Row[]): Promise<DeviceState> {
    const p = runReconcile(rows).finally(() => {
      if (inflightReconcile === p) {
        inflightReconcile = null;
      }
    });
    inflightReconcile = p;
    return p;
  }

  // A call while a run is in flight does not share that run (its rows may be older than the caller's): it chains one
  // more run, with the latest rows given, after the in-flight one settles; further calls meanwhile share that run.
  function reconcile(rows: Row[]): Promise<DeviceState> {
    if (inflightReconcile === null) {
      return startReconcile(rows);
    }
    chainedRows = rows;
    if (chainedReconcile === null) {
      chainedReconcile = inflightReconcile.then(noop, noop).then(() => {
        chainedReconcile = null;
        return startReconcile(chainedRows);
      });
    }
    return chainedReconcile;
  }

  function fail(kind: string): { ok: false; kind: string } {
    return { ok: false, kind };
  }

  // Re-reads the browser's subscription into the snapshot; unreadable counts as none.
  async function reread(reg: PushRegistrationLike): Promise<void> {
    const read = await readSubscription(reg);
    setSnapFromSub(read === null ? null : read.v);
  }

  async function doPrepare(): Promise<PrepareResult> {
    const sup = support();
    if (sup !== "supported") {
      return { ok: false, kind: sup };
    }
    let key: KeyResult;
    try {
      key = await server.getKey();
    } catch {
      key = { ok: false, kind: "unavailable" };
    }
    if (!key.ok) {
      if (key.kind === "webpush_disabled") {
        return { ok: false, kind: "webpush_disabled" };
      }
      return { ok: false, kind: key.kind === "session_ended" ? "session_ended" : "webpush_unavailable" };
    }
    let bytes: Uint8Array<ArrayBuffer>;
    try {
      bytes = new Uint8Array(base64UrlToBytes(key.publicKey));
    } catch {
      return { ok: false, kind: "webpush_unavailable" };
    }
    const reg = await bounded(() => env.registration());
    if (reg === null) {
      return { ok: false, kind: "sw_unavailable" };
    }
    const read = await readSubscription(reg);
    if (read === null) {
      return { ok: false, kind: "sw_unavailable" };
    }
    prepared = { reg, key: bytes };
    setSnapFromSub(read.v);
    return { ok: true };
  }

  function prepare(): Promise<PrepareResult> {
    return runOperation<PrepareResult>("prepare", async () => {
      const r = await doPrepare();
      lastPrepare = r;
      return r;
    }) as Promise<PrepareResult>;
  }

  async function registerOnce(body: RegistrationBody): Promise<RegisterResult> {
    try {
      return await server.register(body);
    } catch {
      return { ok: false, kind: "unavailable" };
    }
  }

  async function doTurnOn(rows: Row[]): Promise<TurnOnResult> {
    // (2) last-prepare check
    if (lastPrepare === null) {
      return fail("sw_unavailable");
    }
    if (!lastPrepare.ok) {
      return fail(lastPrepare.kind);
    }
    const p = prepared;
    if (p === null) {
      return fail("sw_unavailable");
    }
    // (3) permission check, live and synchronous
    const perm = env.permission();
    if (perm === "denied") {
      return fail("denied");
    }
    // Fail closed: an unreadable subscription (a reconcile read timed out) could be another account's, so never subscribe over it.
    if (snap.s === "unknown") {
      return fail("subscribe_failed");
    }
    const reconcileAtTap = inflightReconcile !== null;
    const existing = snapSub;
    const options = { userVisibleOnly: true, applicationServerKey: p.key };

    // The first gesture-gated call, before any await.
    let permCall: Promise<NotificationPermission> | null = null;
    let subCall: Promise<PushSubscriptionLike> | null = null;
    if (perm === "default") {
      permCall = call(() => env.requestPermission());
    } else if (existing === null) {
      subCall = call(() => p.reg.pushManager.subscribe(options));
    }

    let awaited = false;
    if (permCall !== null) {
      let answer: NotificationPermission;
      try {
        answer = await permCall;
      } catch {
        return fail("subscribe_failed");
      }
      awaited = true;
      if (answer === "denied") {
        return fail("denied");
      }
      if (answer !== "granted") {
        return fail("dismissed");
      }
    }
    if (subCall === null) {
      if (existing !== null) {
        let ok = false;
        try {
          ok = await existing.unsubscribe();
        } catch {
          ok = false;
        }
        awaited = true;
        if (!ok) {
          await reread(p.reg);
          return fail("subscribe_failed");
        }
        setSnap({ s: "none" }, null);
      }
      subCall = call(() => p.reg.pushManager.subscribe(options));
    }
    let created: PushSubscriptionLike;
    try {
      created = await subCall;
    } catch (e) {
      if (awaited && isNotAllowed(e)) {
        setSnap({ s: "none" }, null);
        return fail("needs_tap");
      }
      await reread(p.reg);
      return fail("subscribe_failed");
    }

    // The subscription is created in this attempt: any failure below unsubscribes it and only it.
    const drop = async (): Promise<void> => {
      try {
        await created.unsubscribe();
      } catch {
        // best effort
      }
      setSnap({ s: "none" }, null);
    };
    let json: ReturnType<PushSubscriptionLike["toJSON"]> = {};
    try {
      json = created.toJSON();
    } catch {
      // treated as missing keys below
    }
    const p256dh = json.keys?.p256dh;
    const auth = json.keys?.auth;
    if (typeof p256dh !== "string" || typeof auth !== "string") {
      await drop();
      return fail("subscribe_failed");
    }

    let list = rows;
    if (reconcileAtTap) {
      try {
        const listed = await server.list();
        if (listed.ok) {
          list = listed.rows;
        }
      } catch {
        // fall back to the argument
      }
    }
    const rec = safeRead();
    let replaces: number | undefined;
    if (rec !== null) {
      if (list.some((r) => r.kind === "webpush" && r.id === rec.rowId)) {
        replaces = rec.rowId;
      } else {
        safeClear();
      }
    }
    const body: RegistrationBody = {
      subscription: { endpoint: created.endpoint, keys: { p256dh, auth } },
      device: deviceLabel(env.userAgent, env.maxTouchPoints),
    };
    let res = await registerOnce(replaces === undefined ? body : { ...body, replaces });
    if (!res.ok && res.kind === "not_found" && replaces !== undefined) {
      safeClear();
      res = await registerOnce(body);
    }
    if (!res.ok) {
      await drop();
      return fail(res.kind);
    }
    safeClear();
    safeWrite({
      user: userKey,
      rowId: res.row.id,
      fingerprint: res.row.fingerprint ?? endpointFingerprint(created.endpoint),
    });
    safeClaim();
    setSnap(
      { s: "subscribed", endpoint: created.endpoint, fingerprint: endpointFingerprint(created.endpoint) },
      created,
    );
    return { ok: true, rowId: res.row.id };
  }

  function turnOn(rows: Row[]): Promise<TurnOnResult> {
    return runOperation<TurnOnResult>("turnOn", () => doTurnOn(rows)) as Promise<TurnOnResult>;
  }

  // Unsubscribes the browser subscription unless the marker names another account; used by turnOff and retryUnsubscribe.
  async function unsubscribeBrowser(): Promise<TurnOffResult> {
    if (heldByOther()) {
      safeClear();
      return { ok: true };
    }
    const unsubFailed = fail("unsubscribe_failed");
    const reg = await bounded(() => env.registration());
    if (reg === null) {
      return unsubFailed;
    }
    const read = await readSubscription(reg);
    if (read === null) {
      return unsubFailed;
    }
    if (read.v !== null) {
      let ok = false;
      try {
        ok = await read.v.unsubscribe();
      } catch {
        ok = false;
      }
      if (!ok) {
        return unsubFailed;
      }
    }
    safeClear();
    setSnap({ s: "none" }, null);
    release();
    return { ok: true };
  }

  async function doTurnOff(): Promise<TurnOffResult> {
    const rec = safeRead();
    if (rec !== null) {
      safeWrite({ ...rec, turnOffPending: true });
      let res: RemoveResult;
      try {
        res = await server.remove(rec.rowId);
      } catch {
        res = { ok: false, kind: "unavailable" };
      }
      if (!res.ok) {
        if (res.kind === "session_ended") {
          return fail("session_ended");
        }
        if (res.kind === "destination_changed") {
          const back: DeviceRecord = { user: rec.user, rowId: rec.rowId, fingerprint: rec.fingerprint };
          safeWrite(back);
          return fail("destination_changed");
        }
        if (res.kind !== "not_found") {
          return fail("delete_failed");
        }
      }
      // The marker stays until the browser unsubscribe succeeds, so a reload can still offer the retry.
    }
    return unsubscribeBrowser();
  }

  function turnOff(): Promise<TurnOffResult> {
    return runOperation<TurnOffResult>("turnOff", doTurnOff) as Promise<TurnOffResult>;
  }

  function retryUnsubscribe(): Promise<TurnOffResult> {
    return runOperation<TurnOffResult>("retryUnsubscribe", unsubscribeBrowser) as Promise<TurnOffResult>;
  }

  function forgetRow(id: number): void {
    const rec = safeRead();
    if (rec !== null && rec.rowId === id) {
      safeClear();
    }
  }

  return {
    support,
    prepare,
    turnOn,
    turnOff,
    retryUnsubscribe,
    forgetRow,
    reconcile,
    runOperation,
    snapshot: () => snap,
  };
}
