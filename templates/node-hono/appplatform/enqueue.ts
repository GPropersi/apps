// Put jobs on the app's queue in the envelope the platform job runner expects (port of enqueue.py / enqueue.go).
//
// Limits come from platform/jobs/CONTRACT.md section 1: the serialized envelope is at most 65536 UTF-8 bytes and the
// queue holds at most 1000 items. `Enqueuer.enqueue` checks, in order: the job is declared (before any Redis command),
// the payload encodes, the envelope fits, `LLEN` is under the cap, then `LPUSH`. Each refusal writes nothing. The `LLEN`
// check and the `LPUSH` are two commands, so the cap is a soft bound under concurrent enqueues. Redis errors (OOM,
// NOPERM, connection) propagate unchanged.
import { Redis } from "ioredis";
import { ConfigError, PREFIX_RE, type Config } from "./config.js";
import * as ulid from "./ulid.js";

export const MAX_ENVELOPE_BYTES = 65536;
export const MAX_QUEUE_LEN = 1000;
export const MIN_DEDUPE_TTL_SECONDS = 1;
export const MAX_DEDUPE_TTL_SECONDS = 7 * 24 * 3600;
/** At most one outage log line per this many milliseconds. */
export const ERROR_LOG_WINDOW_MS = 30_000;

const JOB_NAME_RE = /^[a-z][a-z0-9_-]{0,62}$/;
const DEDUPE_KEY_RE = /^[A-Za-z0-9._:-]{1,128}$/;

/** Base of every error the enqueuer throws itself (Redis errors are not wrapped). */
export class EnqueueError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

/** The job is not in the app's app.yaml `jobs[]`. Thrown before any Redis command. */
export class UndeclaredJob extends EnqueueError {}
/** The serialized envelope is over 65536 bytes; nothing was written. */
export class EnvelopeTooLarge extends EnqueueError {}
/** The queue already holds 1000 items; nothing was written. */
export class QueueFull extends EnqueueError {}
/** The `enqueueUnique` key or ttl is outside the allowed range. Thrown before any Redis command. */
export class InvalidDedupeKey extends EnqueueError {}

/** The part of ioredis the Enqueuer uses, so tests can record and fail commands. */
export interface RedisClient {
  llen(key: string): Promise<number>;
  lpush(key: string, ...values: Buffer[]): Promise<number>;
  set(key: string, value: string, mode: "EX", ttlSeconds: number, flag: "NX"): Promise<"OK" | null>;
  del(...keys: string[]): Promise<number>;
}

type RedisConfig = Pick<Config, "redisHost" | "redisPort" | "redisUser" | "redisPassword">;

export interface NewRedisOptions {
  clock?: () => number;
  log?: (line: string) => void;
}

function errorClass(err: unknown): string {
  const name = err instanceof Error ? err.constructor.name : typeof err;
  return /^[A-Za-z0-9_]{1,64}$/.test(name) ? name : "Error";
}

/**
 * The app's Redis client: one connection (the shared Redis serves many apps), a timeout on every call, and no command
 * ever queued or retried (a retried LPUSH could enqueue a job twice). Reconnect stays on so a Redis restart heals.
 * Connection errors are logged by class only, at most once per 30 s through the injected clock.
 */
export function newRedis(cfg: RedisConfig, opts: NewRedisOptions = {}): Redis {
  const clock = opts.clock ?? Date.now;
  const log = opts.log ?? ((line: string): void => console.error(line));
  const client = new Redis({
    host: cfg.redisHost,
    port: cfg.redisPort,
    username: cfg.redisUser,
    password: cfg.redisPassword,
    lazyConnect: true,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 0,
    autoResendUnfulfilledCommands: false, // an in-flight LPUSH is never re-sent after a reconnect
    connectTimeout: 2000,
    commandTimeout: 5000,
  });
  let last: number | undefined;
  client.on("error", (err: unknown) => {
    const now = clock();
    if (last !== undefined && now - last < ERROR_LOG_WINDOW_MS) return;
    last = now;
    log(`redis error class=${errorClass(err)}`);
  });
  return client;
}

/** Compact JSON like Go's encoder with HTML escaping off; U+2028/2029 are escaped as Go does. NaN and Infinity are refused. */
function dumps(value: unknown): string {
  const text = JSON.stringify(value, (_key, v: unknown) => {
    if (typeof v === "number" && !Number.isFinite(v)) throw new TypeError("number is not finite");
    if (typeof v === "bigint") throw new TypeError("bigint is not encodable");
    return v;
  });
  if (typeof text !== "string") throw new TypeError("value is not encodable");
  return text.replaceAll(String.fromCharCode(0x2028), "\\u2028").replaceAll(String.fromCharCode(0x2029), "\\u2029");
}

interface Prepared {
  id: string;
  body: Buffer;
}

export interface EnqueuerOptions {
  now?: () => Date;
  log?: (line: string) => void;
}

/** Adds jobs to the app's queue (`<prefix>jobs:queue`). */
export class Enqueuer {
  private readonly rdb: RedisClient;
  private readonly prefix: string;
  private readonly queueKey: string;
  private readonly declared: ReadonlySet<string>;
  private readonly now: () => Date;
  private readonly log: (line: string) => void;

  constructor(rdb: RedisClient | null | undefined, keyPrefix: string, declared: Iterable<string>, opts: EnqueuerOptions = {}) {
    if (rdb === null || rdb === undefined) throw new EnqueueError("enqueuer needs a redis client");
    if (typeof keyPrefix !== "string" || !PREFIX_RE.test(keyPrefix)) {
      throw new ConfigError(["REDIS_KEY_PREFIX is invalid"]);
    }
    const names = new Set<string>();
    for (const name of declared) {
      if (typeof name !== "string" || !JOB_NAME_RE.test(name)) {
        throw new EnqueueError("enqueuer given an invalid job name");
      }
      names.add(name);
    }
    this.rdb = rdb;
    this.prefix = keyPrefix;
    this.queueKey = keyPrefix + "jobs:queue";
    this.declared = names;
    this.now = opts.now ?? ((): Date => new Date());
    this.log = opts.log ?? ((line: string): void => console.error(line));
  }

  private prepare(job: string, payload: unknown): Prepared {
    if (!this.declared.has(job)) throw new UndeclaredJob("job is not declared in app.yaml");
    const now = this.now();
    const ms = now.getTime();
    if (!Number.isSafeInteger(ms)) throw new EnqueueError("enqueue clock must return a valid date");
    let id: string;
    try {
      id = ulid.next(ms);
    } catch {
      throw new EnqueueError("enqueue clock is out of range");
    }
    const enqueuedAt = now.toISOString().slice(0, 19) + "Z";
    let text: string;
    try {
      // Built by hand so the key order is fixed and the payload is encoded exactly once.
      text =
        '{"v":1,"id":' + dumps(id) + ',"job":' + dumps(job) + ',"payload":' + dumps(payload === undefined ? null : payload) +
        ',"enqueued_at":' + dumps(enqueuedAt) + "}";
    } catch (err) {
      throw new EnqueueError(`enqueue '${job}': payload: ${err instanceof Error ? err.message : "not encodable"}`);
    }
    const body = Buffer.from(text, "utf8");
    if (body.byteLength > MAX_ENVELOPE_BYTES) throw new EnvelopeTooLarge("job envelope is over 65536 bytes");
    return { id, body };
  }

  private async checkRoom(): Promise<void> {
    if ((await this.rdb.llen(this.queueKey)) >= MAX_QUEUE_LEN) throw new QueueFull("job queue is full");
  }

  /** Queue `job` with `payload` (any JSON-encodable value) and return the new job id (a ULID). */
  async enqueue(job: string, payload: unknown = null): Promise<string> {
    const prepared = this.prepare(job, payload);
    await this.checkRoom();
    await this.rdb.lpush(this.queueKey, prepared.body);
    return prepared.id;
  }

  /**
   * `enqueue` that queues at most one job per (job, key) within `ttlSeconds` (1 s to 7 days).
   *
   * Order: declared job, key and ttl, payload and size, the queue cap (QueueFull stores no key), then
   * `SET <prefix>jobs:dedupe:<job>:<key> <id> NX EX <ttl>`. Returns null, queuing nothing, when the key already exists.
   * If the LPUSH then fails the key is deleted (best effort; a leftover key expires after the ttl) so a retry can
   * enqueue. An ambiguous LPUSH error can double-enqueue; the consumer's own idempotency absorbs that.
   */
  async enqueueUnique(job: string, key: string, ttlSeconds: number, payload: unknown = null): Promise<string | null> {
    if (!this.declared.has(job)) throw new UndeclaredJob("job is not declared in app.yaml");
    if (
      typeof key !== "string" ||
      !DEDUPE_KEY_RE.test(key) ||
      typeof ttlSeconds !== "number" ||
      !Number.isInteger(ttlSeconds) ||
      ttlSeconds < MIN_DEDUPE_TTL_SECONDS ||
      ttlSeconds > MAX_DEDUPE_TTL_SECONDS
    ) {
      throw new InvalidDedupeKey("invalid dedupe key or ttl");
    }
    const prepared = this.prepare(job, payload);
    await this.checkRoom();
    const dedupeKey = `${this.prefix}jobs:dedupe:${job}:${key}`;
    if ((await this.rdb.set(dedupeKey, prepared.id, "EX", ttlSeconds, "NX")) === null) return null;
    try {
      await this.rdb.lpush(this.queueKey, prepared.body);
    } catch (err) {
      try {
        await this.rdb.del(dedupeKey);
      } catch (delErr) {
        this.log(`dedupe key cleanup failed job=${job} error=${errorClass(delErr)}`);
      }
      throw err;
    }
    return prepared.id;
  }
}
