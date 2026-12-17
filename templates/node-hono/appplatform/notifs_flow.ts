// The pieces of the phone-notifications settings flow that sit above the client (the Node twin of the other templates' flow helpers).
import {
  NotifsError,
  NotifsRetryable,
  NotifsUnconfigured,
  type DestinationState,
  type Message,
  type PasswordReset,
  type PersonalDestinationInput,
  type Provisioned,
  type Result,
} from "./notifs.js";

/** Messages delivery-api puts in a 422 answer that the callers branch on. */
export const MSG_NO_PUBLISHER = "app has no ntfy publisher";
export const MSG_NO_PERSONAL_DST = "personal destination not available for recipient";
export const MSG_NO_DEST_MATCHED = "no destination matched";

/** Wall-clock nanoseconds at load minus the monotonic clock then: `WALL_OFFSET_NS + hrtime` never repeats or goes back. */
const WALL_OFFSET_NS = BigInt(Date.now()) * 1_000_000n - process.hrtime.bigint();

const SETUP_BASE ="https://notifs-setup.4irl.app/";

/** The part of the 4irl-notifs client the notification settings routes use; `NotifsClient` satisfies it and tests fake it. */
export interface Notifier {
  provision(email: string): Promise<Provisioned>;
  resetPassword(email: string): Promise<PasswordReset>;
  createPersonalDestination(email: string, dest: PersonalDestinationInput): Promise<number>;
  deletePersonalDestination(email: string, destId: number): Promise<void>;
  lookupPersonalDestinations(email: string, ids: number[]): Promise<Map<number, DestinationState>>;
  send(m: Message): Promise<Result>;
  ensurePublisher(): Promise<void>;
}

/** `quote_plus(s, safe="")`: everything but letters, digits and `_.-~` is percent-encoded, a space is `+`. */
function quotePlus(s: string): string {
  // A lone surrogate would make encodeURIComponent throw; it becomes U+FFFD first.
  const wellFormed = s.replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, "�");
  return encodeURIComponent(wellFormed)
    .replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase())
    .replace(/%20/g, "+");
}

/** The link to the phone-setup page for one person of one app; `name` is the display name it shows. */
export function notifsSetupUrl(appId: string, userId: string, name: string): string {
  return `${SETUP_BASE}?app=${quotePlus(appId)}&user=${quotePlus(userId)}&name=${quotePlus(name)}`;
}

/** `err` and what it was explicitly raised from (`new Error(..., {cause})`), each once. */
function* chain(err: unknown): Generator<unknown> {
  const seen = new Set<unknown>();
  let cur = err;
  while (cur !== undefined && cur !== null && !seen.has(cur)) {
    seen.add(cur);
    yield cur;
    cur = cur instanceof Error ? cur.cause : undefined;
  }
}

/** The HTTP status of a NotifsError in err's chain, or 0. */
export function notifsStatus(err: unknown): number {
  for (const e of chain(err)) {
    if (e instanceof NotifsError) return e.status;
  }
  return 0;
}

/** Whether err came from the notifs client (as opposed to the database). */
export function isNotifsErr(err: unknown): boolean {
  for (const e of chain(err)) {
    if (e instanceof NotifsError || e instanceof NotifsUnconfigured || e instanceof NotifsRetryable) return true;
  }
  return false;
}

/** Whether err is a 422 whose message contains `msg`. */
export function isNotifsMsg(err: unknown, msg: string): boolean {
  for (const e of chain(err)) {
    if (e instanceof NotifsError) return e.status === 422 && e.text.includes(msg);
  }
  return false;
}

/**
 * The test-send limiter. It is in-process (reset by a restart, not shared across replicas), accepted for an anti-spam
 * guard. Lookup and record are one synchronous step, so concurrent requests on one key cannot both pass.
 */
export class TestLimiter {
  private readonly cooldownS: number;
  private readonly clock: () => number;
  private readonly seen = new Map<string, number>();

  /** `clock` returns monotonic seconds. */
  constructor(cooldownS: number, clock: () => number = () => performance.now() / 1000) {
    this.cooldownS = cooldownS;
    this.clock = clock;
  }

  /**
   * Record `key` and return `[true, 0]`, or, when `key` was recorded less than the cooldown ago, `[false, seconds until
   * it may be used again]`. The key is recorded before the send, so a failed send still counts.
   */
  allow(key: string): [boolean, number] {
    const now = this.clock();
    for (const [k, started] of [...this.seen]) {
      if (now >= started + this.cooldownS) this.seen.delete(k);
    }
    const started = this.seen.get(key);
    if (started !== undefined) return [false, started + this.cooldownS - now];
    this.seen.set(key, now);
    return [true, 0];
  }

  trackedKeys(): number {
    return this.seen.size;
  }
}

/**
 * The one-off message a test route sends. `key` distinguishes the target (never a raw email); the idempotency key is
 * unique per click because a fixed key would dedupe. `nowNs` is for tests.
 */
export function testMessage(
  title: string,
  body: string,
  recipient: string,
  via: string,
  key: string,
  personalIds: number[] | null = null,
  nowNs?: bigint,
): Message {
  const ns = nowNs ?? WALL_OFFSET_NS + process.hrtime.bigint();
  return {
    channel: "all",
    idempotencyKey: `test-${key}-${ns}`,
    recipient,
    via,
    personalDestinationIds: personalIds,
    title,
    body,
  };
}

/**
 * Send `m`; when the app has no ntfy publisher yet, mint one with `ensurePublisher` and resend once with the same key.
 * A failed mint is thrown as is (a 429 stays a NotifsError); a second missing publisher is thrown as is, never looped.
 */
export async function sendWithPublisher(n: Pick<Notifier, "send" | "ensurePublisher">, m: Message): Promise<Result> {
  try {
    return await n.send(m);
  } catch (err) {
    if (!isNotifsMsg(err, MSG_NO_PUBLISHER)) throw err;
  }
  await n.ensurePublisher();
  return await n.send(m);
}
