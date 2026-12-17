// The phone-notification routes behind the `/api` gate (fastapi-react `notify.py`; go-react `notify.go`,
// `notify_ntfy.go`, `notify_destinations.go`).
//
// They register only when app.yaml says `notifs: true`; without the flag the paths fall to the gate's JSON 404, after its
// 401. Each route is a thin adapter (guard, normalised identity, counting body read) around a flow that signals its early
// replies with exceptions:
//
// - `Reply` carries a finished response (409, 429, 404 ...);
// - `Unavailable` is `500 notify_unavailable` (a hub error or no notifier);
// - `Fail` is `500 internal` (a store failure, a pool timeout included).
//
// Failures are logged by step and class or status only: an error text can carry an email, a URL or a secret.
import { createHash, randomBytes } from "node:crypto";

import { retryAfterSeconds } from "../appplatform/limiter.js";
import {
  DestinationState,
  NotifsError,
  NotifsRetryable,
  NotifsUnconfigured,
  notifsAppId,
  type PersonalDestinationInput,
} from "../appplatform/notifs.js";
import { destinationHint, InvalidLabel, validDestination } from "../appplatform/notifs_destination.js";
import {
  isNotifsErr,
  isNotifsMsg,
  MSG_NO_DEST_MATCHED,
  MSG_NO_PERSONAL_DST,
  notifsSetupUrl,
  notifsStatus,
  sendWithPublisher,
  TestLimiter,
  testMessage,
} from "../appplatform/notifs_flow.js";
import { normalizeNotifyEmail, readBody, refuseStateChange } from "./http.js";
import { errorClass, type Log } from "./log.js";
import type { ApiHandler, ApiRegistrar, AppContext, Deps } from "./main.js";
import { jsonError } from "./replies.js";
import type { AppStore, Destination } from "./store.js";

export const TEST_COOLDOWN_S = 30; // how long one person waits between test sends to the same target
export const MAX_DESTINATIONS = 10;
export const SIGNING_SECRET_LEN = 32;
export const TEST_BODY = "Notifications will reach you here.";

const INT64_MAX = (1n << 63n) - 1n;
const ID_SYNTAX = /^[+-]?[0-9]+$/; // Go's ParseInt base 10
const DECODER = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true });

/** A finished answer: a status and an error code (never a success body). */
class Reply extends Error {
  readonly status: number;
  readonly code: string;
  readonly headers: Record<string, string>;
  constructor(status: number, code: string, headers: Record<string, string> = {}) {
    super("reply");
    this.status = status;
    this.code = code;
    this.headers = headers;
  }
}

/** `notify_unavailable`; `cause` null means no notifier is configured. */
class Unavailable extends Error {
  readonly step: string;
  readonly origin: unknown;
  constructor(step: string, origin: unknown) {
    super("unavailable");
    this.step = step;
    this.origin = origin;
  }
}

/** `internal`; `cause` is only ever logged by class. */
class Fail extends Error {
  readonly step: string;
  readonly origin: unknown;
  constructor(step: string, origin: unknown) {
    super("fail");
    this.step = step;
    this.origin = origin;
  }
}

/** The in-transaction signal that the cap was reached (answered 409, nothing created). */
class TooManyDestinations extends Error {}

/** The bounded, non-identifying token that stands for an email in an idempotency key. */
function emailDigest(email: string): string {
  return createHash("sha256").update(email, "utf8").digest("hex").slice(0, 16);
}

/** The id in a destination path: Go's ParseInt syntax, 1..2^63-1; anything else is null (a 404). */
function pathId(raw: string): bigint | null {
  if (!ID_SYNTAX.test(raw) || raw.length > 30) return null;
  const n = BigInt(raw);
  return n >= 1n && n <= INT64_MAX ? n : null;
}

/** D from the wire contract. It never carries the URL or a signing secret. An id past 2^53 cannot be a JSON number: it
 *  throws, which `run` answers as a store failure. */
function destinationJson(d: Destination): Record<string, unknown> {
  if (d.id > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError("destination id is not a safe integer");
  return { id: Number(d.id), kind: d.kind, label: d.label, hint: d.hint, stale: d.stale };
}

/** A JSON string member (absent or null is empty, as Go's decoder leaves it); null when it is not a string. */
function stringField(doc: Record<string, unknown>, key: string): string | null {
  const value = Object.hasOwn(doc, key) ? doc[key] : null;
  if (value === null || value === undefined) return "";
  return typeof value === "string" ? value.replace(/\p{Cs}/gu, "�") : null;
}

/**
 * Add the phone state to `out`. A failed read (a pool timeout included) never fails the response: it is logged (step and
 * class only, never the email) and `phone` is omitted.
 */
export async function addPhone(
  out: Record<string, unknown>,
  store: AppStore,
  email: string,
  step: string,
  log: Log,
): Promise<void> {
  try {
    out["phone"] = await store.phoneState(email);
  } catch (err) {
    log(`phone state read failed step=${step} class=${errorClass(err)}`);
  }
}

/** Register the 8 routes through `api` (so they join the 405 table and the HEAD check). Called only when the declared app
 *  has `notifs` on; otherwise nothing is registered (fail closed). */
export function registerNotify(api: ApiRegistrar, deps: Deps): void {
  if (!deps.declaredApp.notifs) return;
  const store = deps.store;
  const notifier = deps.notifs;
  const appName = deps.declaredApp.name;
  let appId: string;
  try {
    appId = notifsAppId(deps.declaredApp.notifsId);
  } catch {
    appId = ""; // no notifier is built for an invalid id, so no setup link is ever made from it
  }
  const limiter = new TestLimiter(TEST_COOLDOWN_S, deps.monotonic ?? ((): number => deps.clock() / 1000));

  const setupUrl = (userId: string): string => notifsSetupUrl(appId, userId, appName);
  const testTitle = (): string => `${appName} test notification`;

  function rateLimited(wait: number | null = null): Reply {
    return new Reply(429, "rate_limited", wait === null ? {} : { "Retry-After": String(retryAfterSeconds(wait)) });
  }

  async function withPhone(c: AppContext, out: Record<string, unknown>, email: string, step: string): Promise<Response> {
    await addPhone(out, store, email, step, deps.log);
    return c.json(out);
  }

  async function read<T>(step: string, work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (err) {
      throw new Fail(step, err);
    }
  }

  /** Run one flow: its early replies and failures become the JSON answers; nothing escapes as the framework's. */
  async function run(c: AppContext, flow: () => Promise<Response>): Promise<Response> {
    const where = `method=${c.req.method} path=${JSON.stringify(c.req.path)}`;
    try {
      return await flow();
    } catch (err) {
      if (err instanceof Reply) return jsonError(c, err.status as 400 | 404 | 409 | 429, err.code, err.headers);
      if (err instanceof Fail) {
        deps.log(`request failed ${where} step=${err.step} class=${errorClass(err.origin)}`);
        return jsonError(c, 500, "internal");
      }
      if (err instanceof Unavailable) {
        const cause = err.origin;
        let detail: string;
        if (cause instanceof NotifsError) detail = `status=${cause.status}`;
        else if (cause instanceof NotifsUnconfigured) detail = "class=unconfigured";
        else if (cause === null) detail = "class=no_client";
        else detail = "class=unavailable";
        deps.log(`notify failed ${where} step=${err.step} ${detail}`);
        return jsonError(c, 500, "notify_unavailable");
      }
      deps.log(`request failed ${where} step=unexpected class=${errorClass(err)}`);
      return jsonError(c, 500, "internal");
    }
  }

  /** The normalised identity, or the 401 (unreachable behind the gate; fail closed anyway). */
  function identity(c: AppContext): string | Response {
    const email = normalizeNotifyEmail(c.get("email"));
    return email === "" ? jsonError(c, 401, "unauthenticated") : email;
  }

  /** The start of every write: the guard, the normalised identity, then the capped body (ignored by most routes, but read
   *  so the 4 KiB cap answers 413). */
  async function preamble(c: AppContext): Promise<{ email: string; body: Uint8Array } | Response> {
    const refused = refuseStateChange(c);
    if (refused !== null) return refused;
    const email = identity(c);
    if (typeof email !== "string") return email;
    const body = await readBody(c);
    if (body === null) return jsonError(c, 413, "too_large");
    return { email, body };
  }

  /** The person's ntfy id; a person who is not set up is the 409 reply. */
  async function storedNtfyUser(email: string, step: string): Promise<string> {
    const stored = await read(step, () => store.getNtfyUserId(email));
    if (stored === null || stored === "") throw new Reply(409, "ntfy_not_set_up");
    return stored;
  }

  /** The row scoped to the caller's email. Missing, non-numeric or another person's is 404 `not_found`, never 403. */
  async function ownDestination(email: string, rawId: string): Promise<Destination> {
    const id = pathId(rawId);
    if (id === null) throw new Reply(404, "not_found");
    const row = await read("get destination", () => store.getOwnDestination(id, email));
    if (row === null) throw new Reply(404, "not_found");
    return row;
  }

  // ---- ntfy -------------------------------------------------------------------------------------------------------

  /**
   * Set the person up for phone push, or return the existing setup (password null).
   *
   * Provision runs inside one transaction under the per-person advisory lock: a concurrent first call waits, then sees the
   * stored id and never provisions again (a second provision would issue a fresh password and invalidate the first). It
   * holds one pooled connection for one bounded notifs call; the pool is 2 connections against a role limit of 3, so do
   * not raise it. If provision succeeds but the local write (or the commit) then fails, the answer is 500 internal and the
   * one-time password is lost (never logged or returned): tap Set up again (the repeat provision returns password null and
   * writes the missing row), then Generate for a new password.
   */
  async function ntfySetup(c: AppContext, email: string): Promise<Response> {
    if (notifier === null) throw new Unavailable("ntfy", null);
    let userId: string;
    let password: string;
    try {
      ({ userId, password } = await store.notifsTransaction(async (tx) => {
        await tx.lockNotifsEmail(email);
        const current = await tx.getNtfyUserId(email);
        if (current !== null && current !== "") return { userId: current, password: "" };
        const provisioned = await notifier.provision(email);
        if (provisioned.userId === "") throw new NotifsRetryable("notifs provision: no user id");
        await tx.setNtfyUserId(email, provisioned.userId);
        return { userId: provisioned.userId, password: provisioned.password };
      }));
    } catch (err) {
      if (isNotifsErr(err)) throw new Unavailable("ntfy provision", err);
      throw new Fail("ntfy provision store", err);
    }
    return withPhone(c, { user_id: userId, setup_url: setupUrl(userId), password: password === "" ? null : password }, email, "ntfy");
  }

  async function ntfyReset(c: AppContext, email: string): Promise<Response> {
    const stored = await storedNtfyUser(email, "ntfy reset user");
    if (notifier === null) throw new Unavailable("ntfy reset", null);
    let res;
    try {
      res = await notifier.resetPassword(email);
    } catch (err) {
      const status = notifsStatus(err);
      if (status === 404) throw new Reply(409, "ntfy_not_set_up");
      if (status === 429) throw new Reply(429, "rate_limited");
      throw new Unavailable("ntfy reset", err);
    }
    if (res.password === "") {
      // The old password is already invalid: never show the person a blank one.
      throw new Unavailable("ntfy reset", new NotifsRetryable("notifs reset: empty password"));
    }
    const out = { password: res.password, setup_url: setupUrl(res.userId === "" ? stored : res.userId) };
    return withPhone(c, out, email, "ntfy reset");
  }

  async function ntfyTest(c: AppContext, email: string): Promise<Response> {
    // Preconditions come before the limiter so they never start the cooldown.
    await storedNtfyUser(email, "ntfy test user");
    if (notifier === null) throw new Unavailable("ntfy test", null);
    const [allowed, wait] = limiter.allow(`${email}|ntfy`);
    if (!allowed) throw rateLimited(wait);
    const message = testMessage(testTitle(), TEST_BODY, email, "ntfy", `ntfy-${emailDigest(email)}`, null);
    try {
      await sendWithPublisher(notifier, message);
    } catch (err) {
      if (isNotifsMsg(err, MSG_NO_DEST_MATCHED)) throw new Reply(409, "ntfy_not_set_up");
      if (notifsStatus(err) === 429) throw new Reply(429, "rate_limited");
      throw new Unavailable("ntfy test", err);
    }
    return withPhone(c, {}, email, "ntfy test");
  }

  // ---- destinations -----------------------------------------------------------------------------------------------

  async function destinationsList(c: AppContext, email: string): Promise<Response> {
    const rows = await read("list destinations", () => store.listDestinations(email));
    return c.json({ destinations: rows.map(destinationJson) });
  }

  /** A delivery-api 400 is the person's URL (public-address rule or not); anything else is notify_unavailable. */
  function createFailed(err: unknown): Reply | Unavailable {
    if (err instanceof NotifsError && err.status === 400) {
      return new Reply(400, err.text.includes("must resolve to public addresses") ? "url_not_public" : "invalid_url");
    }
    return new Unavailable("create destination", err);
  }

  /**
   * Add a Discord or webhook destination.
   *
   * The count check, the remote create and the insert all run in one transaction under the per-person advisory lock, so
   * concurrent adds cannot pass the cap together. If the remote destination was created but the local insert or the commit
   * fails, the remote one is deleted again (best effort). Known limits: a create that fails ambiguously (a timeout after
   * delivery-api stored it) leaves no id to clean up, and a commit that errors after committing makes the cleanup delete the
   * remote copy of a stored row; the check and test routes then mark that row stale, so the person re-adds it. A webhook's
   * signing secret is generated here, sent to delivery-api and returned once in the 201; it is never stored or logged.
   */
  async function destinationCreate(c: AppContext, email: string, payload: Uint8Array): Promise<Response> {
    const invalidUrl = (): Reply => new Reply(400, "invalid_url");
    let doc: unknown;
    try {
      doc = JSON.parse(DECODER.decode(payload));
    } catch {
      throw invalidUrl();
    }
    if (typeof doc !== "object" || doc === null || Array.isArray(doc)) throw invalidUrl();
    const fields = doc as Record<string, unknown>;
    const kind = stringField(fields, "kind");
    const label = stringField(fields, "label");
    const url = stringField(fields, "url");
    if ((kind !== "discord" && kind !== "webhook") || label === null || url === null) throw invalidUrl();
    let cleanLabel: string;
    try {
      cleanLabel = validDestination(kind, label, url);
    } catch (err) {
      if (err instanceof InvalidLabel) throw new Reply(400, "invalid_label");
      throw invalidUrl(); // anything unforeseen fails closed as invalid_url
    }
    if (notifier === null) throw new Unavailable("create destination", null);

    let signingSecret = "";
    let secrets: Record<string, string>;
    if (kind === "discord") {
      secrets = { webhook_url: url };
    } else {
      signingSecret = randomBytes(SIGNING_SECRET_LEN).toString("base64url"); // no padding
      secrets = { url, signing_secret: signingSecret };
    }
    const destIn: PersonalDestinationInput = { label: cleanLabel, type: kind, secrets };

    const state: { notifsId: number; createErr: unknown } = { notifsId: 0, createErr: null };
    let row: Destination;
    try {
      row = await store.notifsTransaction(async (tx) => {
        await tx.lockNotifsEmail(email);
        if ((await tx.countDestinations(email)) >= MAX_DESTINATIONS) throw new TooManyDestinations();
        try {
          state.notifsId = await notifier.createPersonalDestination(email, destIn);
        } catch (err) {
          state.createErr = err;
          throw err;
        }
        return tx.insertDestination(email, state.notifsId, kind, cleanLabel, destinationHint(url));
      });
    } catch (err) {
      if (err instanceof TooManyDestinations) throw new Reply(409, "too_many_destinations");
      if (state.createErr !== null) throw createFailed(state.createErr);
      if (state.notifsId !== 0) {
        // The remote destination exists but was not stored: remove it so it is not orphaned.
        try {
          await notifier.deletePersonalDestination(email, state.notifsId);
        } catch (cleanupErr) {
          deps.log(`notify cleanup failed step=delete orphan destination status=${notifsStatus(cleanupErr)}`);
        }
      }
      throw new Fail("store destination", err);
    }
    const out: Record<string, unknown> = { destination: destinationJson(row) };
    if (signingSecret !== "") out["signing_secret"] = signingSecret;
    await addPhone(out, store, email, "create destination", deps.log);
    return c.json(out, 201);
  }

  /** Re-check a stale destination: a deliverable one is un-staled. Only a stale row asks the notifier; a non-stale row
   *  answers unchanged with no remote call. */
  async function destinationCheck(c: AppContext, email: string, rawId: string): Promise<Response> {
    let d = await ownDestination(email, rawId);
    let gone = false;
    if (d.stale) {
      if (notifier === null) throw new Unavailable("check destination", null);
      let found: Map<number, DestinationState>;
      try {
        found = await notifier.lookupPersonalDestinations(email, [d.notifsId]);
      } catch (err) {
        throw new Unavailable("check destination", err);
      }
      const state = found.get(d.notifsId) ?? DestinationState.UNDELIVERABLE;
      const id = d.id;
      if (state === DestinationState.GONE) {
        // Absent from a successful lookup: deleted in notifications, so drop the local row.
        if ((await read("delete gone destination", () => store.deleteOwnDestination(id, email))) === 0) {
          throw new Reply(404, "not_found"); // deleted concurrently
        }
        gone = true;
      } else if (state === DestinationState.DELIVERABLE) {
        // Only a deliverable id clears the flag; an undeliverable one stays stale and still answers 200.
        if ((await read("clear stale", () => store.setOwnDestinationStale(false, id, email))) === 0) {
          throw new Reply(404, "not_found");
        }
        d = { ...d, stale: false };
      }
    }
    const out: Record<string, unknown> = { destination: destinationJson(d) };
    if (gone) out["gone"] = true;
    return withPhone(c, out, email, "check destination");
  }

  /** Remove the remote destination first, then the local row. A failed remote delete keeps the row so the person can
   *  retry; a remote 404 counts as already gone, so if the local delete then fails the retry succeeds. */
  async function destinationDelete(c: AppContext, email: string, rawId: string): Promise<Response> {
    const d = await ownDestination(email, rawId);
    if (notifier === null) throw new Unavailable("delete destination", null);
    try {
      await notifier.deletePersonalDestination(email, d.notifsId);
    } catch (err) {
      if (notifsStatus(err) !== 404) throw new Unavailable("delete destination", err);
    }
    await read("delete destination row", () => store.deleteOwnDestination(d.id, email));
    return withPhone(c, {}, email, "delete destination");
  }

  /** Mark the destination stale only when the lookup confirms it is not deliverable. */
  async function staleAfterRejectedTest(notify: NonNullable<typeof notifier>, email: string, d: Destination): Promise<Reply | Unavailable> {
    let found: Map<number, DestinationState>;
    try {
      found = await notify.lookupPersonalDestinations(email, [d.notifsId]);
    } catch (err) {
      return new Unavailable("destination test lookup", err);
    }
    const state = found.get(d.notifsId) ?? DestinationState.UNDELIVERABLE;
    if (state === DestinationState.DELIVERABLE) {
      return new Unavailable("destination test", new Error("rejected but deliverable"));
    }
    if (state === DestinationState.GONE) {
      // Deleted in notifications: drop the local row; the page treats 404 as "row gone". 0 rows answers the same 404.
      await read("delete gone destination", () => store.deleteOwnDestination(d.id, email));
      return new Reply(404, "not_found");
    }
    if ((await read("stale destination", () => store.setOwnDestinationStale(true, d.id, email))) === 0) {
      return new Reply(404, "not_found"); // deleted concurrently
    }
    return new Reply(409, "destination_stale");
  }

  async function destinationTest(c: AppContext, email: string, rawId: string): Promise<Response> {
    const d = await ownDestination(email, rawId);
    // Preconditions come before the limiter so they never start the cooldown.
    if (d.stale) throw new Reply(409, "destination_stale");
    if (notifier === null) throw new Unavailable("destination test", null);
    const target = `dst-${d.id}`;
    const [allowed, wait] = limiter.allow(`${email}|${target}`);
    if (!allowed) throw rateLimited(wait);
    const message = testMessage(testTitle(), TEST_BODY, email, "personal", `${target}-${emailDigest(email)}`, [d.notifsId]);
    try {
      await notifier.send(message);
    } catch (err) {
      if (isNotifsMsg(err, MSG_NO_PERSONAL_DST)) throw await staleAfterRejectedTest(notifier, email, d);
      if (notifsStatus(err) === 429) throw new Reply(429, "rate_limited");
      // Any other 422 and every 409 land here: a delivery-api config problem must not stale a good destination.
      throw new Unavailable("destination test", err);
    }
    return withPhone(c, {}, email, "destination test");
  }

  // ---- the adapters -----------------------------------------------------------------------------------------------

  const listRoute: ApiHandler = (c) =>
    run(c, async () => {
      const email = identity(c);
      return typeof email === "string" ? destinationsList(c, email) : email;
    });

  function writeRoute(flow: (c: AppContext, email: string, body: Uint8Array) => Promise<Response>): ApiHandler {
    return (c) =>
      run(c, async () => {
        const pre = await preamble(c);
        return pre instanceof Response ? pre : flow(c, pre.email, pre.body);
      });
  }

  api.route("GET", "/api/notify/destinations", listRoute);
  api.route("POST", "/api/notify/destinations", writeRoute((c, email, body) => destinationCreate(c, email, body)));
  api.route("POST", "/api/notify/destinations/:id/check", writeRoute((c, email) => destinationCheck(c, email, c.req.param("id") ?? "")));
  api.route("POST", "/api/notify/destinations/:id/test", writeRoute((c, email) => destinationTest(c, email, c.req.param("id") ?? "")));
  api.route("DELETE", "/api/notify/destinations/:id", writeRoute((c, email) => destinationDelete(c, email, c.req.param("id") ?? "")));
  api.route("POST", "/api/notify/ntfy", writeRoute((c, email) => ntfySetup(c, email)));
  api.route("POST", "/api/notify/ntfy/reset", writeRoute((c, email) => ntfyReset(c, email)));
  api.route("POST", "/api/notify/ntfy/test", writeRoute((c, email) => ntfyTest(c, email)));
}
