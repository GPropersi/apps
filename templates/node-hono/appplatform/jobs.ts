/**
 * The `/_jobs/<name>` endpoint the platform's job runner calls (port of fastapi-react appplatform/jobs.py).
 *
 * `JobsHandler.handle` is framework-neutral. Checks run in this order: path (404), method (405 with `Allow: POST`),
 * bearer (401, before any body byte is read), declared job (404), body (400), then the job func (a throw or a rejection
 * gives 500, success 200). Every reply is fixed `text/plain` text with nosniff and never echoes a request value, so an
 * unauthenticated caller cannot tell a declared job from an undeclared one. An empty secret throws at construction: the
 * endpoint must never run unauthenticated. The adapter's `readBody` must be bounded in time (a server request timeout).
 */

import { createHash, timingSafeEqual } from "node:crypto";

export const JOBS_PATH_PREFIX = "/_jobs/";
export const MAX_JOB_BODY = 1 << 20;
export const MAX_LOGGED = 80;

const INT64_MIN = -(1n << 63n);
const INT64_MAX = (1n << 63n) - 1n;
const INTEGER_LITERAL = /^-?\d+$/;

/** The jobs secret is empty. */
export class NoJobsSecretError extends Error {
  constructor() {
    super("jobs secret is empty");
    this.name = "NoJobsSecretError";
  }
}

export interface JobRequestFields {
  v: number;
  runId: string;
  job: string;
  trigger: string;
  attempt: number;
  scheduledFor?: string | null;
  queueId?: string | null;
  enqueuedAt?: string | null;
  payload?: unknown;
}

/** The POST body the runner sends. `idempotencyKey` is what a job func dedupes on. */
export class JobRequest {
  readonly v: number;
  readonly runId: string;
  readonly job: string;
  readonly trigger: string;
  readonly attempt: number;
  readonly scheduledFor: string | null;
  readonly queueId: string | null;
  readonly enqueuedAt: string | null;
  readonly payload: unknown;

  constructor(f: JobRequestFields) {
    this.v = f.v;
    this.runId = f.runId;
    this.job = f.job;
    this.trigger = f.trigger;
    this.attempt = f.attempt;
    this.scheduledFor = f.scheduledFor ?? null;
    this.queueId = f.queueId ?? null;
    this.enqueuedAt = f.enqueuedAt ?? null;
    this.payload = f.payload ?? null;
  }

  /** The queue id for a queued run, else the run id (a scheduled run). Delivery is at least once. */
  get idempotencyKey(): string {
    return this.queueId || this.runId;
  }
}

export type JobFunc = (req: JobRequest) => Promise<void> | void;

export interface Reply {
  status: number;
  headers: Record<string, string>;
  body: Uint8Array;
}

export interface JobsHandlerOptions {
  log?: (line: string) => void;
}

/** Bound an untrusted value before it is logged (callers quote it with JSON.stringify, which escapes newlines). */
export function clip(value: string): string {
  return value.slice(0, MAX_LOGGED);
}

function quoted(value: string): string {
  return JSON.stringify(clip(value));
}

// ignoreBOM keeps a leading BOM in the string, so JSON.parse refuses it (as Python and Go do).
const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const ENCODER = new TextEncoder();

function optStr(value: unknown): value is string | null | undefined {
  return value === null || value === undefined || typeof value === "string";
}

/** An int64 JSON integer: a float such as `1.0`, an exponent or a value beyond int64 is refused, as Go and Python do. */
function isInt64(value: unknown, source: string | undefined): value is number {
  if (typeof value !== "number" || !Number.isInteger(value)) return false;
  // Fail closed: without the literal text (a missing key, or a runtime lacking JSON.parse source access, Node >= 21
  // has it) a float or an imprecise big number cannot be told from an integer.
  if (source === undefined || !INTEGER_LITERAL.test(source)) return false;
  const exact = BigInt(source);
  return exact >= INT64_MIN && exact <= INT64_MAX;
}

type ReviverContext = { source?: string };

/** Decode and type-check the body; null for anything the runner would not send. */
function parseRequest(body: Uint8Array): JobRequest | null {
  const sources = new Map<object, Record<string, string>>();
  const reviver = function (this: object, key: string, value: unknown, context?: ReviverContext): unknown {
    if ((key === "v" || key === "attempt") && context?.source !== undefined) {
      const seen = sources.get(this) ?? {};
      seen[key] = context.source;
      sources.set(this, seen);
    }
    return value;
  };
  let data: unknown;
  try {
    data = JSON.parse(UTF8.decode(body), reviver);
  } catch {
    return null; // not UTF-8, not JSON, trailing garbage, or nested past the stack
  }
  if (data === null || typeof data !== "object" || Array.isArray(data)) return null;
  const obj = data as Record<string, unknown>;
  const seen = sources.get(obj) ?? {};
  const v = Object.hasOwn(obj, "v") ? obj["v"] : 0;
  const attempt = Object.hasOwn(obj, "attempt") ? obj["attempt"] : 0;
  const runId = Object.hasOwn(obj, "run_id") ? obj["run_id"] : "";
  const job = Object.hasOwn(obj, "job") ? obj["job"] : "";
  let trigger = Object.hasOwn(obj, "trigger") ? obj["trigger"] : "";
  if (trigger === null) trigger = ""; // Go decodes a null string as ""
  if (!(isInt64(v, seen["v"]) && isInt64(attempt, seen["attempt"]))) return null;
  if (!(typeof runId === "string" && typeof job === "string" && typeof trigger === "string")) return null;
  const scheduledFor = obj["scheduled_for"];
  const queueId = obj["queue_id"];
  const enqueuedAt = obj["enqueued_at"];
  if (!(optStr(scheduledFor) && optStr(queueId) && optStr(enqueuedAt))) return null;
  return new JobRequest({ v, runId, job, trigger, attempt, scheduledFor, queueId, enqueuedAt, payload: obj["payload"] });
}

export class JobsHandler {
  readonly #secretSum: Buffer;
  readonly #funcs: Map<string, JobFunc | null>;
  readonly #log: (line: string) => void;

  constructor(secret: Uint8Array, funcs: Map<string, JobFunc | null>, opts: JobsHandlerOptions = {}) {
    if (secret.byteLength === 0) throw new NoJobsSecretError();
    this.#secretSum = createHash("sha256").update("Bearer ").update(secret).digest();
    this.#funcs = new Map(funcs);
    const sink = opts.log ?? ((line: string) => console.log(line));
    // A failing log sink must never turn a reply into a thrown error.
    this.#log = (line) => {
      try {
        sink(line);
      } catch {
        // dropped on purpose
      }
    };
  }

  /** Compare fixed-length digests in constant time, so neither the content nor the length of the secret shows. */
  #authorized(authorization: string | undefined): boolean {
    const got = createHash("sha256")
      .update(authorization ?? "", "utf8")
      .digest();
    return timingSafeEqual(got, this.#secretSum);
  }

  #reply(job: string, status: number, why: string, extra: Record<string, string> = {}): Reply {
    this.#log(`jobs: call job=${quoted(job)} status=${status} why=${JSON.stringify(why)}`);
    // A fixed plain-text reason: the runner shows it as the error text and no request value is ever echoed.
    const headers = { "Content-Type": "text/plain; charset=utf-8", "X-Content-Type-Options": "nosniff", ...extra };
    return { status, headers, body: ENCODER.encode(why + "\n") };
  }

  /** Answer one call. `readBody(n)` returns up to n bytes, is called at most once and only after the bearer. */
  async handle(
    method: string,
    path: string,
    authorization: string | undefined,
    readBody: (n: number) => Promise<Uint8Array>,
  ): Promise<Reply> {
    const job = path.startsWith(JOBS_PATH_PREFIX) ? path.slice(JOBS_PATH_PREFIX.length) : "";
    if (job === "" || job.includes("/")) return this.#reply(job, 404, "not found");
    if (method !== "POST") return this.#reply(job, 405, "method not allowed", { Allow: "POST" });
    if (!this.#authorized(authorization)) return this.#reply(job, 401, "unauthorized");
    if (!this.#funcs.has(job)) return this.#reply(job, 404, "job not declared");
    let body: Uint8Array;
    try {
      body = await readBody(MAX_JOB_BODY + 1);
    } catch (err) {
      this.#log(`jobs: job=${quoted(job)} body read failed: ${quoted(describe(err))}`);
      return this.#reply(job, 400, "bad request body");
    }
    const req = body.byteLength <= MAX_JOB_BODY ? parseRequest(body) : null;
    if (req === null || req.v !== 1 || req.runId === "" || req.job !== job || req.attempt < 1) {
      return this.#reply(job, 400, "bad request body");
    }
    try {
      // A null func succeeds with no work (verifyJobs rejects it at startup); a throw or rejection is never a 2xx.
      await this.#funcs.get(job)?.(req);
    } catch (err) {
      this.#log(`jobs: job=${quoted(job)} run_id=${quoted(req.runId)} failed: ${quoted(describe(err))}`);
      return this.#reply(job, 500, "job failed");
    }
    return this.#reply(job, 200, "ok");
  }
}

function describe(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${err.message}` : typeof err;
}
