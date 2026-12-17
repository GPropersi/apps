// A shared rig for the /api tests (the model is fastapi-react `api_harness.py` and `fakes.py`): an in-memory store that
// records what was written, a fake enqueuer, and a verifier whose token IS the identity, driven through `app.request()`.
import { AccessRejected, HEADER, Reason } from "../../appplatform/access.js";
import { JobsHandler } from "../../appplatform/jobs.js";
import {
  DestinationState,
  type Message,
  type PasswordReset,
  type PersonalDestinationInput,
  type Provisioned,
  type Result,
} from "../../appplatform/notifs.js";
import type { Notifier } from "../../appplatform/notifs_flow.js";
import { createApp, type Deps } from "../main.js";
import type { AppStore, Destination, Item, NotifsTx, PhoneState } from "../store.js";

export const HOST = "app.example.test";
export const EMAIL = "user@example.test";
/** Tokens the fake verifier maps to an empty and a whitespace-only identity (any other token is the identity itself). */
export const BLANK = "<blank>";
export const SPACES = "<spaces>";
export const JSON_HEADERS = { "Content-Type": "application/json" };
export const FIXED_TIME = new Date("2026-01-02T03:04:05.678Z");

/** One stored destination (the owner in `email`); `id` is a plain number here and a bigint at the store boundary. */
export interface DestRow {
  id: number;
  email: string;
  notifsId: number;
  kind: string;
  label: string;
  hint: string;
  stale: boolean;
}

function destinationOf(d: DestRow): Destination {
  return { id: BigInt(d.id), notifsId: d.notifsId, kind: d.kind, label: d.label, hint: d.hint, stale: d.stale };
}

export class FakeDb implements AppStore {
  // Phone notifications: notifs_users, destinations (an object per row, owner in `email`), the advisory locks.
  ntfyUsers = new Map<string, string>();
  dests: DestRow[] = [];
  nextDestId = 1; // a bigserial does not roll back, so neither does this
  failGetNtfy: Error | null = null;
  failCounts: Error | null = null;
  failSetNtfy: Error | null = null;
  failInsertDest: Error | null = null;
  failDeleteDest: Error | null = null;
  commits = 0;
  private readonly lockTails = new Map<string, Promise<void>>();

  /** Seed a destination row directly (no remote call); returns its id. */
  addDest(email: string, notifsId: number, kind = "discord", label = "d", hint = "abc"): number {
    const row: DestRow = { id: this.nextDestId, email, notifsId, kind, label, hint, stale: false };
    this.nextDestId += 1;
    this.dests.push(row);
    return row.id;
  }

  dest(id: number): DestRow | undefined {
    return this.dests.find((d) => d.id === id);
  }

  /** The row the test knows exists. */
  mustDest(id: number): DestRow {
    const row = this.dest(id);
    if (row === undefined) throw new Error(`no destination ${id}`);
    return row;
  }

  /** Take the advisory lock of `email`; the returned function releases it. Waiters queue in order. */
  private acquire(email: string): Promise<() => void> {
    const before = this.lockTails.get(email) ?? Promise.resolve();
    let release: () => void = () => undefined;
    const mine = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.lockTails.set(
      email,
      before.then(() => mine),
    );
    return before.then(() => release);
  }

  async notifsTransaction<T>(fn: (tx: NotifsTx) => Promise<T>): Promise<T> {
    this.gate(null);
    const undo: Array<() => void> = [];
    const held = new Map<string, () => void>();
    const tx: NotifsTx = {
      lockNotifsEmail: async (email) => {
        if (held.has(email)) return; // re-entrant within one transaction, like pg_advisory_xact_lock
        held.set(email, await this.acquire(email));
      },
      getNtfyUserId: (email) => this.getNtfyUserId(email),
      setNtfyUserId: (email, userId) => {
        if (this.failSetNtfy !== null) return Promise.reject(this.failSetNtfy);
        if (!this.ntfyUsers.has(email)) {
          // ON CONFLICT DO NOTHING
          this.ntfyUsers.set(email, userId);
          undo.push(() => this.ntfyUsers.delete(email));
        }
        return Promise.resolve();
      },
      countDestinations: (email) => Promise.resolve(this.dests.filter((d) => d.email === email).length),
      insertDestination: (email, notifsId, kind, label, hint) => {
        if (this.failInsertDest !== null) return Promise.reject(this.failInsertDest);
        const row = this.dest(this.addDest(email, notifsId, kind, label, hint));
        if (row === undefined) return Promise.reject(new Error("insert lost its row"));
        undo.push(() => {
          this.dests = this.dests.filter((d) => d !== row);
        });
        return Promise.resolve(destinationOf(row));
      },
    };
    try {
      const result = await fn(tx);
      this.commits += 1;
      return result;
    } catch (err) {
      for (const step of undo.reverse()) step();
      throw err;
    } finally {
      for (const release of held.values()) release();
    }
  }

  async phoneState(email: string): Promise<PhoneState> {
    const ntfy = (await this.getNtfyUserId(email)) !== null;
    this.gate(this.failCounts);
    const mine = this.dests.filter((d) => d.email === email);
    return { ntfy, destinations: mine.length, stale_destinations: mine.filter((d) => d.stale).length };
  }

  getNtfyUserId(email: string): Promise<string | null> {
    try {
      this.gate(this.failGetNtfy);
    } catch (e) {
      return Promise.reject(e as Error);
    }
    return Promise.resolve(this.ntfyUsers.get(email) ?? null);
  }

  listDestinations(email: string): Promise<Destination[]> {
    try {
      this.gate(null);
    } catch (e) {
      return Promise.reject(e as Error);
    }
    return Promise.resolve(
      this.dests
        .filter((d) => d.email === email)
        .sort((a, b) => a.id - b.id)
        .map(destinationOf),
    );
  }

  getOwnDestination(id: bigint, email: string): Promise<Destination | null> {
    try {
      this.gate(null);
    } catch (e) {
      return Promise.reject(e as Error);
    }
    const row = this.dests.find((d) => BigInt(d.id) === id && d.email === email);
    return Promise.resolve(row === undefined ? null : destinationOf(row));
  }

  setOwnDestinationStale(stale: boolean, id: bigint, email: string): Promise<number> {
    try {
      this.gate(null);
    } catch (e) {
      return Promise.reject(e as Error);
    }
    const row = this.dests.find((d) => BigInt(d.id) === id && d.email === email);
    if (row === undefined) return Promise.resolve(0);
    row.stale = stale;
    return Promise.resolve(1);
  }

  deleteOwnDestination(id: bigint, email: string): Promise<number> {
    try {
      this.gate(this.failDeleteDest);
    } catch (e) {
      return Promise.reject(e as Error);
    }
    const row = this.dests.find((d) => BigInt(d.id) === id && d.email === email);
    if (row === undefined) return Promise.resolve(0);
    this.dests = this.dests.filter((d) => d !== row);
    return Promise.resolve(1);
  }

  items: Item[] = [];
  members = new Set<string>();
  searches = 0;
  nextId = 1n;
  idStart: bigint | null = null;
  failList: Error | null = null;
  failItems: Error | null = null;
  failMembers: Error | null = null;
  failSearch: Error | null = null;
  /** Every operation rejects with this (a saturated pool: the checkout timed out). */
  checkoutError: Error | null = null;

  private gate(own: Error | null): void {
    if (this.checkoutError !== null) throw this.checkoutError;
    if (own !== null) throw own;
  }

  recordMember(email: string): Promise<void> {
    try {
      this.gate(this.failMembers);
    } catch (e) {
      return Promise.reject(e as Error);
    }
    this.members.add(email);
    return Promise.resolve();
  }

  listItems(): Promise<Item[]> {
    try {
      this.gate(this.failList);
    } catch (e) {
      return Promise.reject(e as Error);
    }
    return Promise.resolve([...this.items].reverse().slice(0, 50));
  }

  createItem(text: string, createdBy: string, source: string): Promise<Item> {
    try {
      this.gate(this.failItems);
    } catch (e) {
      return Promise.reject(e as Error);
    }
    const id = this.idStart ?? this.nextId;
    this.nextId += 1n;
    const item: Item = { id, text, createdBy, source, createdAt: FIXED_TIME };
    this.items.push(item);
    return Promise.resolve(item);
  }

  searchMembers(prefix: string, upper: string, viewer: string, maxRows: number): Promise<string[]> {
    try {
      this.gate(this.failSearch);
    } catch (e) {
      return Promise.reject(e as Error);
    }
    this.searches += 1;
    const rows = [...this.members].filter((m) => m >= prefix && m < upper && m !== viewer).sort();
    return Promise.resolve(rows.slice(0, maxRows));
  }
}

export class FakeEnqueuer {
  calls: Array<[string, unknown]> = [];
  error: Error | null = null;

  enqueue(job: string, payload?: unknown): Promise<string> {
    if (this.error !== null) return Promise.reject(this.error);
    this.calls.push([job, payload]);
    return Promise.resolve("01TESTULID0000000000000000");
  }

  enqueueUnique(): Promise<string | null> {
    return Promise.reject(new Error("not used"));
  }
}

/**
 * A notifier that records its calls (go-react `fakeNotifs`). Like delivery-api, `provision` returns a password only the
 * first time it provisions an email. `sendErrs` is consumed one entry per send (null is a success); once empty, send
 * succeeds. `provisionGate` makes the first provision signal `provisionEntered` and wait for the gate.
 */
export class FakeNotifs implements Notifier {
  provisioned = new Map<string, string>();
  provisionCalls = 0;
  provisionErr: Error | null = null;
  provisionGate: Promise<void> | null = null;
  provisionEntered: (() => void) | null = null;
  resetCalls = 0;
  resetRes: PasswordReset = { userId: "", password: "reset-pw" };
  resetErr: Error | null = null;
  sends: Message[] = [];
  sendErrs: Array<Error | null> = [];
  ensureCalls = 0;
  ensureErr: Error | null = null;
  /** Ids the lookup reports deliverable. */
  lookups = new Set<number>();
  /** Ids the lookup reports gone (wins over `lookups`). */
  gone = new Set<number>();
  lookupErr: Error | null = null;
  createdId = 100;
  createErr: Error | null = null;
  createIn: PersonalDestinationInput[] = [];
  deleted: number[] = [];
  deleteErr: Error | null = null;
  /** Runs at the start of every lookup: a hook to change state mid-flight. */
  onLookup: (() => void) | null = null;

  async provision(email: string): Promise<Provisioned> {
    this.provisionCalls += 1;
    const { provisionErr: err, provisionGate: gate, provisionEntered: entered } = this;
    this.provisionGate = this.provisionEntered = null; // the gate holds the first call only
    entered?.();
    if (gate !== null) await gate;
    if (err !== null) throw err;
    const known = this.provisioned.get(email);
    if (known !== undefined) return { userId: known, personHash: "", password: "" }; // already provisioned: no password
    const userId = `u-${this.provisioned.size + 1}`;
    this.provisioned.set(email, userId);
    return { userId, personHash: "", password: "first-pw" };
  }

  resetPassword(): Promise<PasswordReset> {
    this.resetCalls += 1;
    return this.resetErr !== null ? Promise.reject(this.resetErr) : Promise.resolve(this.resetRes);
  }

  createPersonalDestination(_email: string, dest: PersonalDestinationInput): Promise<number> {
    this.createIn.push(dest);
    if (this.createErr !== null) return Promise.reject(this.createErr);
    this.createdId += 1;
    return Promise.resolve(this.createdId);
  }

  deletePersonalDestination(_email: string, destId: number): Promise<void> {
    this.deleted.push(destId);
    return this.deleteErr !== null ? Promise.reject(this.deleteErr) : Promise.resolve();
  }

  lookupPersonalDestinations(_email: string, ids: number[]): Promise<Map<number, DestinationState>> {
    this.onLookup?.();
    if (this.lookupErr !== null) return Promise.reject(this.lookupErr);
    const out = new Map<number, DestinationState>();
    for (const id of ids) {
      if (this.gone.has(id)) out.set(id, DestinationState.GONE);
      else if (this.lookups.has(id)) out.set(id, DestinationState.DELIVERABLE);
      else out.set(id, DestinationState.UNDELIVERABLE);
    }
    return Promise.resolve(out);
  }

  send(m: Message): Promise<Result> {
    this.sends.push(m);
    const err = this.sendErrs.length === 0 ? null : (this.sendErrs.shift() ?? null);
    return err !== null ? Promise.reject(err) : Promise.resolve({ status: 202, messageId: "", duplicate: false });
  }

  ensurePublisher(): Promise<void> {
    this.ensureCalls += 1;
    return this.ensureErr !== null ? Promise.reject(this.ensureErr) : Promise.resolve();
  }
}

export interface HarnessOptions {
  /** app.yaml's `notifs` flag. */
  notifs?: boolean;
  /** With `notifs` on, false leaves the client unconfigured (null), the state of an app whose secrets are not delivered. */
  notifier?: boolean;
  /** app.yaml's `name` and `notifs_id`. */
  name?: string;
  stem?: string;
}

export interface DoOptions {
  /** The HTTP method of `drive` (default POST). */
  method?: string;
  /** The identity; null sends no Access header. */
  as?: string | null;
  body?: string | Uint8Array;
  headers?: Record<string, string>;
}

export class ApiHarness {
  readonly db = new FakeDb();
  readonly enqueuer = new FakeEnqueuer();
  readonly logs: string[] = [];
  /** Milliseconds, as `Deps.clock`. */
  now = 0;
  /** Chunks the body stream of `drive` was asked for. */
  pulled = 0;
  readonly app;
  readonly notifier: FakeNotifs | null;
  readonly deps: Deps;

  constructor(opts: HarnessOptions = {}) {
    const notifs = opts.notifs ?? false;
    this.notifier = notifs && (opts.notifier ?? true) ? new FakeNotifs() : null;
    const deps: Deps = {
      verifier: {
        verify: (token: string) => {
          if (token === "") return Promise.reject(new AccessRejected(Reason.MISSING));
          if (token === BLANK) return Promise.resolve("");
          if (token === SPACES) return Promise.resolve("   ");
          return Promise.resolve(token);
        },
      },
      jobs: new JobsHandler(Buffer.from("test-secret-value"), new Map([["add-note", () => undefined]]), {
        log: (l) => this.logs.push(l),
      }),
      store: this.db,
      enqueuer: this.enqueuer,
      notifs: this.notifier,
      declaredApp: { name: opts.name ?? "x", notifs, notifsId: opts.stem ?? "" },
      staticDir: null,
      clock: () => this.now,
      log: (l) => this.logs.push(l),
      draining: () => false,
    };
    this.deps = deps;
    this.app = createApp(deps);
  }

  private headersFor(opts: DoOptions): Record<string, string> {
    const as = opts.as === undefined ? EMAIL : opts.as;
    return { host: HOST, ...(as === null ? {} : { [HEADER]: as }), ...(opts.headers ?? {}) };
  }

  do(method: string, path: string, opts: DoOptions = {}): Promise<Response> {
    const init: RequestInit = { method, headers: this.headersFor(opts) };
    if (opts.body !== undefined && method !== "GET" && method !== "HEAD") init.body = opts.body as RequestInit["body"];
    return Promise.resolve(this.app.request(path, init));
  }

  /** A JSON POST (the content type is the caller's unless it overrides it through `headers`). */
  postJson(path: string, body: string | Uint8Array, opts: Omit<DoOptions, "body"> = {}): Promise<Response> {
    return this.do("POST", path, { ...opts, body, headers: { ...JSON_HEADERS, ...(opts.headers ?? {}) } });
  }

  /** A POST whose body is streamed in `parts` with no Content-Length (chunked); `pulled` counts the parts requested. */
  drive(path: string, parts: Uint8Array[], opts: Omit<DoOptions, "body"> = {}): Promise<Response> {
    this.pulled = 0;
    let at = 0;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull: (controller) => {
          const part = parts[at];
          if (part === undefined) {
            controller.close();
            return;
          }
          at += 1;
          this.pulled += 1;
          controller.enqueue(part);
        },
      },
      { highWaterMark: 0 },
    );
    const init = {
      method: opts.method ?? "POST",
      headers: { ...this.headersFor(opts), ...JSON_HEADERS, ...(opts.headers ?? {}) },
      body: stream,
      duplex: "half",
    };
    return Promise.resolve(this.app.request(path, init as RequestInit));
  }

  noEffect(): boolean {
    return this.db.items.length === 0 && this.enqueuer.calls.length === 0;
  }
}

export async function errorCode(res: Response): Promise<string> {
  const type = res.headers.get("content-type");
  if (type !== "application/json") throw new Error(`content-type is ${String(type)}`);
  return ((await res.json()) as { error: string }).error;
}
