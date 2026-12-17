// Client for 4irl-notifs delivery-api (the Node twin of the platform notifs client in the other templates).
//
// `NotifsClient` talks to delivery-api as one app. It holds no credentials: every call re-reads the four `notifs-*`
// files, so a rotated key is picked up without a restart and construction never needs the files. Redirects are never
// followed (`redirect: "manual"`: the credentials would go with them; a 3xx answer is an error) and one deadline of 10
// seconds covers the whole call, the body read included.
//
// Errors carry no request value: not the key, the Access pair, an email, a URL or a body. A transport failure is
// classified (`timeout` or `network`) and its own text, which names the URL, is dropped (no `cause`).
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { readCapped, type CappedBody } from "./body.js";

/** Where deploy.sh mounts the app's secrets; the notifs-* files appear there once the key has been delivered. */
export const NOTIFS_SECRETS_DIR = "/run/platform/secrets";

const KEY_FILE = "notifs-key";
const CLIENT_ID_FILE = "notifs-access-client-id";
const CLIENT_SECRET_FILE = "notifs-access-client-secret";
const BASE_URL_FILE = "notifs-base-url";

/** The deadline of a whole call, in milliseconds. */
export const NOTIFS_TIMEOUT_MS = 10_000;
export const MAX_BODY_BYTES = 1 << 20;
export const MAX_ERROR_TEXT = 200;

/** The registrar prefix: an app's notifs app_id is this plus its app.yaml `notifs_id`. */
export const NOTIFS_APP_ID_PREFIX = "apps_";

const STEM_RE = /^[a-z0-9][a-z0-9_]{0,57}$/;
const APP_ID_RE = /^[a-z0-9][a-z0-9_]{0,62}$/;
/** A header value the client sends: printable ASCII only, so no byte of a notifs-* file is re-encoded or smuggled. */
const HEADER_VALUE_RE = /^[\x21-\x7e]+$/;

/** A notifs-* file is missing or empty (the key has not been delivered yet). No request was made. */
export class NotifsUnconfigured extends Error {
  constructor(message = "platform: notifs is not configured") {
    super(message);
    this.name = new.target.name;
  }
}

/**
 * A network failure, a timeout or an unreadable answer; the same call may succeed later. A 5xx answer is a
 * NotifsServerError instead (it has the status), so test for retry with `isRetryable`, never `instanceof` alone.
 */
export class NotifsRetryable extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

/**
 * A non-success answer from delivery-api (or Cloudflare Access in front of it). `message` is delivery-api's error text
 * (never a request value; empty when the body was not `{"error": "..."}`). Callers classify 401, 403 and 429 by `status`.
 */
export class NotifsError extends Error {
  readonly status: number;
  /** delivery-api's own error text (empty when the body was not `{"error": "..."}`); `message` is `notifs: status N: text`. */
  readonly text: string;
  constructor(status: number, text: string) {
    super(`notifs: status ${status}: ${text}`);
    this.name = new.target.name;
    this.status = status;
    this.text = text;
  }
}

/** A 5xx answer: a NotifsError (it has the status) that is also retryable. */
export class NotifsServerError extends NotifsError {}

/** True for a NotifsRetryable and for a NotifsServerError (JavaScript has no multiple inheritance). */
export function isRetryable(err: unknown): boolean {
  return err instanceof NotifsRetryable || err instanceof NotifsServerError;
}

/**
 * Map an app's `notifs_id` stem (from app.yaml, never its name) to its 4irl-notifs app_id (`birthdays` ->
 * `apps_birthdays`). A stem the registry would refuse, including an empty one, throws: there is no fallback to the app name.
 */
export function notifsAppId(stem: string): string {
  if (!STEM_RE.test(stem)) throw new Error("platform: invalid notifs_id for notifs");
  const appId = NOTIFS_APP_ID_PREFIX + stem;
  if (!APP_ID_RE.test(appId)) throw new Error("platform: invalid notifs_id for notifs");
  return appId;
}

/** One notification. `via` is "ntfy", "personal" or "both" and decides which of the recipient's destinations receive it. */
export interface Message {
  channel: string;
  idempotencyKey: string;
  recipient: string;
  via?: string;
  personalDestinationIds?: number[] | null;
  title?: string;
  body?: string;
}

/** delivery-api's acceptance of a Message. `duplicate` is true when the idempotency key was already used. */
export interface Result {
  status: number;
  messageId: string;
  duplicate: boolean;
}

/** Hold a one-time secret where `JSON.stringify`, `Object.keys` and `util.inspect` never show it. */
function hiddenPassword<T extends object>(base: T, password: string): T & { readonly password: string } {
  return Object.defineProperty(base, "password", { value: password, enumerable: false }) as T & { readonly password: string };
}

/**
 * The answer to provision. `password` is set only when this call generated one (a person's first provision): show it
 * once and never store or log it (it is not enumerable, so it never reaches a log line by accident; read `.password`
 * directly, because a spread or `structuredClone` drops it). The subscriber token is deliberately not exposed.
 */
export type Provisioned = { readonly userId: string; readonly personHash: string; readonly password: string };

/** The answer to resetPassword; `password` is shown once and never stored or logged (not enumerable). */
export type PasswordReset = { readonly userId: string; readonly password: string };

/** What an app registers for one person: a Discord or webhook destination. */
export interface PersonalDestinationInput {
  label?: string;
  type?: string;
  config?: Record<string, string> | null;
  secrets?: Record<string, string> | null;
}

/**
 * What a successful lookup says about one stored destination. The zero value is UNDELIVERABLE so an unset state never
 * deletes a row and never counts as deliverable (fail closed).
 */
export const DestinationState = {
  /** Exists in notifs but is disabled or not opted in. */
  UNDELIVERABLE: 0,
  /** Present, enabled and opted in. */
  DELIVERABLE: 1,
  /** The successful lookup does not list the id, so it was deleted in notifs. */
  GONE: 2,
} as const;
export type DestinationState = (typeof DestinationState)[keyof typeof DestinationState];

export interface LookedUpDestination {
  id: number;
  enabled: boolean;
  optedIn: boolean;
}

/**
 * Classify each requested id: absent is GONE, present with enabled and optedIn both true is DELIVERABLE, present
 * otherwise is UNDELIVERABLE. Ids the caller did not ask about are ignored.
 */
export function deliverable(found: LookedUpDestination[], ids: number[]): Map<number, DestinationState> {
  const byId = new Map(found.map((f) => [f.id, f]));
  const out = new Map<number, DestinationState>();
  for (const id of ids) {
    const f = byId.get(id);
    if (f === undefined) out.set(id, DestinationState.GONE);
    else if (f.enabled && f.optedIn) out.set(id, DestinationState.DELIVERABLE);
    else out.set(id, DestinationState.UNDELIVERABLE);
  }
  return out;
}

export interface NotifsClientOptions {
  /** Replaces the network (tests pass a fake). The default is the global `fetch`. */
  fetch?: typeof fetch;
  /** The app's registry name; every log line carries it beside the notifs app id ("-" is logged when empty). */
  appName?: string;
  /** One line per call (a success, or a failure with its status and class); never a request value. */
  log?: (line: string) => void;
  /** A monotonic clock in milliseconds, for `duration_ms`. */
  now?: () => number;
  /** The whole-call deadline in milliseconds (default 10000). */
  timeoutMs?: number;
}

interface Config {
  key: string;
  clientId: string;
  clientSecret: string;
  baseUrl: string;
}

const UTF8 = new TextDecoder("utf-8", { fatal: true });

/** delivery-api's `{"error": "..."}` text, capped at 200 UTF-8 bytes without splitting a character; empty otherwise. */
function errorText(data: Uint8Array): string {
  let obj: unknown;
  try {
    obj = JSON.parse(UTF8.decode(data));
  } catch {
    return "";
  }
  if (typeof obj !== "object" || obj === null || Array.isArray(obj)) return "";
  const text = (obj as Record<string, unknown>)["error"];
  if (typeof text !== "string") return "";
  const raw = Buffer.from(text, "utf8");
  if (raw.length <= MAX_ERROR_TEXT) return text;
  let end = MAX_ERROR_TEXT;
  while (end > 0 && ((raw[end] as number) & 0xc0) === 0x80) end--;
  return raw.subarray(0, end).toString("utf8");
}

class Unreadable extends Error {}

type Obj = Record<string, unknown>;

function loadsObject(data: Uint8Array): Obj {
  let obj: unknown;
  try {
    obj = JSON.parse(UTF8.decode(data));
  } catch {
    throw new Unreadable();
  }
  if (typeof obj !== "object" || obj === null || Array.isArray(obj)) throw new Unreadable();
  return obj as Obj;
}

function strField(obj: Obj, key: string): string {
  const v = obj[key];
  if (v === undefined || v === null) return "";
  if (typeof v !== "string") throw new Unreadable();
  return v;
}

function boolField(obj: Obj, key: string): boolean {
  const v = obj[key];
  if (v === undefined || v === null) return false;
  if (typeof v !== "boolean") throw new Unreadable();
  return v;
}

function intField(obj: Obj, key: string): number {
  const v = obj[key];
  if (v === undefined || v === null) return 0;
  if (typeof v !== "number" || !Number.isSafeInteger(v)) throw new Unreadable();
  return v;
}

function objField(obj: Obj, key: string): Obj {
  const v = obj[key];
  if (v === undefined || v === null) return {};
  if (typeof v !== "object" || Array.isArray(v)) throw new Unreadable();
  return v as Obj;
}

async function readFileText(path: string): Promise<string> {
  try {
    return UTF8.decode(await readFile(path)).trim();
  } catch {
    throw new NotifsUnconfigured();
  }
}

/** The failure that ends a call at its deadline. */
class Deadline extends Error {}

/**
 * Read at most 1 MiB of `body` through `readCapped`, ending at `deadline` even when the stream never ends. The body is
 * read through a pass-through stream so that this function keeps the real reader and can cancel it: `readCapped` holds
 * the lock on the pass-through, and cancelling the real reader ends its pending read at once.
 */
async function readBody(body: ReadableStream<Uint8Array> | null, deadline: Promise<never>): Promise<CappedBody> {
  if (body === null) return readCapped(null, MAX_BODY_BYTES);
  const reader = body.getReader();
  const passThrough = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await reader.read();
      try {
        if (done) controller.close();
        else controller.enqueue(value);
      } catch {
        // The consumer already cancelled (deadline or cap): nothing is left to feed.
      }
    },
    cancel: (reason) => reader.cancel(reason),
  });
  try {
    return await Promise.race([readCapped(passThrough, MAX_BODY_BYTES), deadline]);
  } catch (err) {
    await reader.cancel().catch(() => undefined);
    throw err;
  }
}

export class NotifsClient {
  private readonly dir: string;
  private readonly appId: string;
  private readonly appName: string;
  private readonly fetchFn: typeof fetch;
  private readonly log: (line: string) => void;
  private readonly now: () => number;
  private readonly timeoutMs: number;

  constructor(secretsDir: string, appId: string, opts: NotifsClientOptions = {}) {
    this.dir = secretsDir;
    this.appId = appId;
    this.appName = opts.appName === undefined || opts.appName === "" ? "-" : opts.appName;
    this.fetchFn = opts.fetch ?? ((input, init) => fetch(input, init));
    this.log = opts.log ?? ((line: string): void => console.error(line));
    this.now = opts.now ?? ((): number => performance.now());
    this.timeoutMs = opts.timeoutMs ?? NOTIFS_TIMEOUT_MS;
  }

  /** Read the four files now. Any missing or empty file, or a base URL that is not an absolute http(s) URL, is NotifsUnconfigured. */
  private async config(): Promise<Config> {
    const key = await readFileText(join(this.dir, KEY_FILE));
    const clientId = await readFileText(join(this.dir, CLIENT_ID_FILE));
    const clientSecret = await readFileText(join(this.dir, CLIENT_SECRET_FILE));
    const baseUrl = await readFileText(join(this.dir, BASE_URL_FILE));
    if (key === "" || clientId === "" || clientSecret === "" || baseUrl === "") throw new NotifsUnconfigured();
    let u: URL;
    try {
      u = new URL(baseUrl);
    } catch {
      throw new NotifsUnconfigured();
    }
    // The WHATWG parser accepts `https:foo` and `https:///foo`; the text itself must carry `scheme://host`.
    if (!/^https?:\/\/[^/?#]+/i.test(baseUrl) || u.hostname === "" || (u.protocol !== "https:" && u.protocol !== "http:")) throw new NotifsUnconfigured();
    return { key, clientId, clientSecret, baseUrl: baseUrl.replace(/\/+$/, "") };
  }

  /**
   * Read the notifs-* files like a call would, with no network, and throw NotifsUnconfigured when any is missing. A
   * reminder scan calls it first so a missing key is one failed run, not one failed job per reminder.
   */
  async configured(): Promise<void> {
    await this.config();
  }

  /**
   * Send one request. `body` is JSON-encoded (undefined sends none). A 2xx answer returns (body, status); anything
   * else throws an error that carries no request value.
   */
  private async doCall(op: string, method: string, path: string, body?: unknown): Promise<{ data: Uint8Array; status: number }> {
    const started = this.now();
    const ids = `app=${this.appName} notifs_app_id=${this.appId} op=${op}`;
    const fail = (status: number, cls: string): void => {
      this.log(`notifs call failed ${ids} status=${status} class=${cls} duration_ms=${Math.round(this.now() - started)}`);
    };

    let cfg: Config;
    try {
      cfg = await this.config();
    } catch (err) {
      if (err instanceof NotifsUnconfigured) fail(0, "unconfigured");
      throw err;
    }
    if (!APP_ID_RE.test(this.appId)) {
      fail(0, "bad_app_id");
      throw new Error("platform: notifs: invalid app id");
    }
    // A non-ASCII or control character in a notifs-* file would be re-encoded or refused by fetch with text that echoes it.
    if (!HEADER_VALUE_RE.test(cfg.clientId) || !HEADER_VALUE_RE.test(cfg.clientSecret) || !HEADER_VALUE_RE.test(cfg.key)) {
      fail(0, "request");
      throw new Error(`platform: notifs ${op}: cannot build request`);
    }
    const headers: Record<string, string> = {
      "CF-Access-Client-Id": cfg.clientId,
      "CF-Access-Client-Secret": cfg.clientSecret,
      Authorization: `Bearer ${cfg.key}`,
      Accept: "application/json",
    };
    let content: string | undefined;
    if (body !== undefined) {
      try {
        content = JSON.stringify(body);
      } catch {
        fail(0, "encode");
        throw new Error(`platform: notifs ${op}: cannot encode request`);
      }
      headers["Content-Type"] = "application/json";
    }

    const ac = new AbortController();
    let onDeadline: (() => void) | undefined;
    const deadline = new Promise<never>((_, reject) => {
      onDeadline = (): void => reject(new Deadline());
    });
    deadline.catch(() => undefined);
    const timer = setTimeout(() => {
      ac.abort();
      onDeadline?.();
    }, this.timeoutMs);

    let status = 0;
    let data: Uint8Array = new Uint8Array(0);
    let readFailure = "";
    try {
      let resp: Response;
      try {
        const init: RequestInit = { method, headers, redirect: "manual", signal: ac.signal };
        if (content !== undefined) init.body = content;
        resp = await Promise.race([this.fetchFn(cfg.baseUrl + "/v1" + path, init), deadline]);
      } catch (err) {
        // The transport error text names the URL, so it is classified and dropped.
        const cls = err instanceof Deadline || ac.signal.aborted ? "timeout" : "network";
        fail(0, cls);
        throw new NotifsRetryable(`notifs ${op}: ${cls}`);
      }
      status = resp.type === "opaqueredirect" ? 302 : resp.status;
      try {
        const got = await readBody(resp.body, deadline);
        data = got.over ? got.bytes.subarray(0, MAX_BODY_BYTES) : got.bytes;
      } catch (err) {
        readFailure = err instanceof Deadline || ac.signal.aborted ? "timeout" : "read";
      }
    } finally {
      clearTimeout(timer);
    }

    if (status >= 200 && status < 300) {
      if (readFailure !== "") {
        fail(status, readFailure);
        throw new NotifsRetryable(readFailure === "timeout" ? `notifs ${op}: timeout` : `notifs ${op}: unreadable response`);
      }
      this.log(`notifs call ${ids} status=${status} duration_ms=${Math.round(this.now() - started)}`);
      return { data, status };
    }
    fail(status, "status");
    const text = errorText(data);
    if (status >= 500) throw new NotifsServerError(status, text);
    throw new NotifsError(status, text);
  }

  private appPath(suffix: string): string {
    return `/apps/${encodeURIComponent(this.appId)}${suffix}`;
  }

  /**
   * Submit one message (`POST /v1/messages`). A retry with the same idempotency key is safe: delivery-api answers
   * duplicate and sends nothing twice. It does not wait for delivery: `Result.status` is the 202 acceptance.
   */
  async send(m: Message): Promise<Result> {
    const to: Record<string, unknown> = { recipient: m.recipient };
    if (m.via !== undefined && m.via !== "") to["via"] = m.via;
    if (m.personalDestinationIds !== undefined && m.personalDestinationIds !== null) {
      to["personal_destination_ids"] = [...m.personalDestinationIds];
    }
    const { data, status } = await this.doCall("send", "POST", "/messages", {
      app_id: this.appId,
      channel: m.channel,
      idempotency_key: m.idempotencyKey,
      to,
      payload: {},
      display: { title: m.title ?? "", body: m.body ?? "" },
    });
    // The message was accepted; an unreadable body must not turn that into a failure (a retry would only be a
    // duplicate), so a decode error leaves the optional fields empty.
    let messageId = "";
    let duplicate = false;
    try {
      const obj = loadsObject(data);
      messageId = strField(objField(obj, "message"), "message_id");
      duplicate = boolField(obj, "duplicate");
    } catch (err) {
      if (!(err instanceof Unreadable)) throw err;
      messageId = "";
      duplicate = false;
    }
    return { status, messageId, duplicate };
  }

  /** Register the person for ntfy push in this app (`POST /v1/apps/{app_id}/provision`). Only call it for an email the person verified. */
  async provision(email: string): Promise<Provisioned> {
    const { data } = await this.doCall("provision", "POST", this.appPath("/provision"), { email });
    try {
      const obj = loadsObject(data);
      return hiddenPassword({ userId: strField(obj, "user_id"), personHash: strField(obj, "person_hash") }, strField(obj, "password"));
    } catch (err) {
      if (!(err instanceof Unreadable)) throw err;
      throw new NotifsRetryable("notifs provision: unreadable response");
    }
  }

  /** Generate a new ntfy password for a provisioned person (`POST .../reset-password`). A 404 `user does not exist` and a 429 arrive as NotifsError. */
  async resetPassword(email: string): Promise<PasswordReset> {
    const { data } = await this.doCall("reset_password", "POST", this.appPath("/reset-password"), { email });
    try {
      const obj = loadsObject(data);
      return hiddenPassword({ userId: strField(obj, "user_id") }, strField(obj, "password"));
    } catch (err) {
      if (!(err instanceof Unreadable)) throw err;
      throw new NotifsRetryable("notifs reset_password: unreadable response");
    }
  }

  /** Register a Discord or webhook destination for the person, already opted in to this app (`POST .../personal-destinations`), and return its id. */
  async createPersonalDestination(email: string, dest: PersonalDestinationInput): Promise<number> {
    const { data } = await this.doCall("create_personal_destination", "POST", this.appPath("/personal-destinations"), {
      email,
      label: dest.label ?? "",
      type: dest.type ?? "",
      config: dest.config ?? {},
      secrets: dest.secrets ?? {},
      opt_in: true,
    });
    let destId: number;
    try {
      destId = intField(objField(loadsObject(data), "personal_destination"), "id");
    } catch (err) {
      if (!(err instanceof Unreadable)) throw err;
      throw new NotifsRetryable("notifs create_personal_destination: unreadable response");
    }
    if (destId === 0) throw new NotifsRetryable("notifs create_personal_destination: response has no id");
    return destId;
  }

  /**
   * Remove one (`DELETE .../personal-destinations/{id}`). The person goes in the JSON body: an empty DELETE body is a
   * 400 `invalid JSON body`. A 404 arrives as NotifsError (already gone).
   */
  async deletePersonalDestination(email: string, destId: number): Promise<void> {
    if (!Number.isSafeInteger(destId)) throw new Error("platform: notifs: invalid destination id");
    await this.doCall("delete_personal_destination", "DELETE", this.appPath(`/personal-destinations/${destId}`), { email });
  }

  /**
   * Ask delivery-api for all of the person's personal destinations (`POST .../personal-destinations/lookup`, which
   * takes only the person) and report a DestinationState for each of `ids`. Other destinations in the answer are
   * ignored. With no ids it returns an empty map without a request; on any error it throws, never returning a map of GONE.
   */
  async lookupPersonalDestinations(email: string, ids: number[]): Promise<Map<number, DestinationState>> {
    if (ids.length === 0) return new Map();
    const { data } = await this.doCall("lookup_personal_destinations", "POST", this.appPath("/personal-destinations/lookup"), { email });
    const found: LookedUpDestination[] = [];
    try {
      const raw = loadsObject(data)["personal_destinations"];
      const list = raw === undefined || raw === null ? [] : raw;
      if (!Array.isArray(list)) throw new Unreadable();
      for (const item of list as unknown[]) {
        if (typeof item !== "object" || item === null || Array.isArray(item)) throw new Unreadable();
        const o = item as Obj;
        found.push({ id: intField(o, "id"), enabled: boolField(o, "enabled"), optedIn: boolField(o, "opted_in") });
      }
    } catch (err) {
      if (!(err instanceof Unreadable)) throw err;
      throw new NotifsRetryable("notifs lookup_personal_destinations: unreadable response");
    }
    return deliverable(found, ids);
  }

  /** Mint this app's ntfy publisher (`POST .../ntfy-publisher` with `{}`), which `to.recipient` sends need once. The token is never returned. */
  async ensurePublisher(): Promise<void> {
    await this.doCall("ensure_publisher", "POST", this.appPath("/ntfy-publisher"), {});
  }
}
