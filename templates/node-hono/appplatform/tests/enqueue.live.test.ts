// Live tests for enqueue.ts against a real Redis (twins of test_enqueue_live.py / enqueue_live_test.go).
//
// They need a Redis with an app ACL user scoped to ~<app>:* (the rule new-db.sh applies), and skip unless TLIVE_ADDR is
// set. The template image test starts that Redis and exports:
//
//   TLIVE_ADDR         host:port of Redis
//   TLIVE_ADMIN_PW     password of the `admin` user (inspection and cleanup only)
//   TLIVE_APP          the app name (the key prefix is "<app>:")
//   TLIVE_APP_PW       password of the app's Redis user, whose name equals the app name
//   TLIVE_ALLOW_FLUSH  must be 1: the tests FLUSHALL, so only ever point them at a throwaway Redis
//
// Run: vitest run -c vitest.live.config.ts
import { Redis } from "ioredis";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MAX_QUEUE_LEN, Enqueuer, QueueFull, newRedis } from "../enqueue.js";

const JOB_RE = /^[a-z][a-z0-9_-]{0,62}$/;
const RFC3339_Z_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

function env(key: string): string {
  const v = process.env[key];
  if (v === undefined || v === "") {
    throw new Error(`${key} is not set: run these tests through the template image test`);
  }
  return v;
}

function hostPort(): { host: string; port: number } {
  const addr = env("TLIVE_ADDR");
  const i = addr.lastIndexOf(":");
  return { host: addr.slice(0, i), port: Number(addr.slice(i + 1)) };
}

// The tests are always registered (so `vitest list` counts them and the suite cannot rot); each skips at run time.
describe("enqueue live", () => {
  let admin!: Redis;
  let adminUp = false;
  const clients: Redis[] = [];

  beforeEach(async (ctx) => {
    if (!process.env["TLIVE_ADDR"]) ctx.skip();
    if (process.env["TLIVE_ALLOW_FLUSH"] !== "1") {
      throw new Error("these tests run FLUSHALL on TLIVE_ADDR: set TLIVE_ALLOW_FLUSH=1 only for a throwaway Redis");
    }
    const { host, port } = hostPort();
    admin = new Redis({ host, port, username: "admin", password: env("TLIVE_ADMIN_PW") });
    adminUp = true;
    await admin.flushall();
  });

  afterEach(async () => {
    if (adminUp) {
      await admin.flushall();
      admin.disconnect();
      adminUp = false;
    }
    for (const c of clients.splice(0)) c.disconnect();
  });

  /** A fresh app client, connected the way run.ts does (bounded by connectTimeout). */
  async function appClient(): Promise<Redis> {
    const { host, port } = hostPort();
    const c = newRedis({ redisHost: host, redisPort: port, redisUser: env("TLIVE_APP"), redisPassword: env("TLIVE_APP_PW") });
    clients.push(c);
    await c.connect();
    return c;
  }

  async function makeEnqueuer(prefix: string, ...jobs: string[]): Promise<{ e: Enqueuer; client: Redis }> {
    const client = await appClient();
    return { e: new Enqueuer(client, prefix, jobs), client };
  }

  it("live lpush lands in the app queue only", async () => {
    const app = env("TLIVE_APP");
    const { e } = await makeEnqueuer(app + ":", "add-note");
    const id = await e.enqueue("add-note", { title: "x" });
    expect((await admin.keys("*")).join(",")).toBe(app + ":jobs:queue");
    const items = await admin.lrange(app + ":jobs:queue", 0, -1);
    expect(items.length).toBe(1);
    // The runner's validator rules (platform/jobs/internal/queue/envelope.go): 26-char id, a job matching the name
    // regex, payload present, an RFC3339 UTC enqueued_at, v == 1.
    const envelope = JSON.parse(items[0] as string) as Record<string, unknown>;
    expect(envelope["v"]).toBe(1);
    expect(envelope["id"]).toBe(id);
    expect(id.length).toBe(26);
    expect(JOB_RE.test(envelope["job"] as string)).toBe(true);
    expect(JSON.stringify(envelope["payload"])).toBe('{"title":"x"}');
    expect(RFC3339_Z_RE.test(envelope["enqueued_at"] as string)).toBe(true);
  });

  it("live full queue refuses at 1000", async () => {
    const app = env("TLIVE_APP");
    await admin.lpush(app + ":jobs:queue", ...new Array<string>(MAX_QUEUE_LEN).fill("x"));
    const { e } = await makeEnqueuer(app + ":", "add-note");
    await expect(e.enqueue("add-note")).rejects.toBeInstanceOf(QueueFull);
    expect(await admin.llen(app + ":jobs:queue")).toBe(MAX_QUEUE_LEN);
  });

  it("live enqueue unique queues once and keeps keys in the prefix", async () => {
    const app = env("TLIVE_APP");
    const { e } = await makeEnqueuer(app + ":", "add-note");
    const id = await e.enqueueUnique("add-note", "rem-1:2026", 3600);
    expect(id === null).toBe(false);
    expect(await e.enqueueUnique("add-note", "rem-1:2026", 3600)).toBeNull();
    expect(await admin.llen(app + ":jobs:queue")).toBe(1);
    const key = app + ":jobs:dedupe:add-note:rem-1:2026";
    expect(await admin.get(key)).toBe(id);
    const ttl = await admin.ttl(key);
    expect(ttl > 0 && ttl <= 3600).toBe(true);
    // An enqueuer on another prefix is refused by the ACL (already at the LLEN room check, before any SET), and a
    // refused call must leave nothing behind.
    const other = await makeEnqueuer("zz" + app + ":", "add-note");
    await expect(other.e.enqueueUnique("add-note", "k", 3600)).rejects.toThrow(/NOPERM/);
    expect((await admin.keys("zz*")).length).toBe(0);
    // The app's ACL must permit both commands enqueueUnique issues on the dedupe key, and refuse them outside the prefix.
    const { client } = await makeEnqueuer(app + ":", "add-note");
    expect(await client.set(app + ":jobs:dedupe:x", "id", "EX", 60, "NX")).toBe("OK");
    await client.del(app + ":jobs:dedupe:x");
    await expect(client.del("zz" + app + ":jobs:dedupe:x")).rejects.toThrow(/NOPERM/);
    await expect(client.set("zz" + app + ":jobs:dedupe:x", "id", "EX", 60, "NX")).rejects.toThrow(/NOPERM/);
  });

  it("live noperm outside the prefix", async () => {
    const app = env("TLIVE_APP");
    // An enqueuer pointed at another app's prefix: the ACL must refuse.
    const { e } = await makeEnqueuer("zz" + app + ":", "add-note");
    await expect(e.enqueue("add-note")).rejects.toThrow(/NOPERM/);
    expect((await admin.keys("*")).length).toBe(0);
  });

  it("first enqueue after boot succeeds with no queue error", async () => {
    // A fresh client connected exactly as run.ts does, then enqueue as the very first command: proves lazyConnect plus
    // enableOfflineQueue: false works once connected.
    const app = env("TLIVE_APP");
    const { e } = await makeEnqueuer(app + ":", "add-note");
    const id = await e.enqueue("add-note", { first: true });
    expect(id.length).toBe(26);
    expect(await admin.llen(app + ":jobs:queue")).toBe(1);
  });
});
