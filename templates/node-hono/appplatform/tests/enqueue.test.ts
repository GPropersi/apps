// Tests for enqueue.ts and ulid.ts (twins of test_enqueue.py / enqueue_test.go). The fake Redis records every command so
// "before any Redis command" and "only these keys" are provable; ioredis-mock is deliberately not used.
import { describe, expect, it } from "vitest";
import { ConfigError } from "../config.js";
import {
  ERROR_LOG_WINDOW_MS,
  MAX_ENVELOPE_BYTES,
  MAX_QUEUE_LEN,
  EnqueueError,
  Enqueuer,
  EnvelopeTooLarge,
  InvalidDedupeKey,
  QueueFull,
  UndeclaredJob,
  newRedis,
  type RedisClient,
} from "../enqueue.js";
import * as ulid from "../ulid.js";

const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const JOB_RE = /^[a-z][a-z0-9_-]{0,62}$/;
const QUEUE = "myapp:jobs:queue";
const DEDUPE = "myapp:jobs:dedupe:add-note:rem-1";
const HOUR = 3600;

interface FakeOptions {
  llen?: number;
  llenErr?: Error;
  pushErr?: Error;
  setErr?: Error;
  delErr?: Error;
}

class FakeRedis implements RedisClient {
  commands: string[] = [];
  pushed = new Map<string, Buffer[]>();
  keys = new Map<string, string>();
  ttls = new Map<string, number>();
  llenValue: number;
  llenErr: Error | undefined;
  pushErr: Error | undefined;
  setErr: Error | undefined;
  delErr: Error | undefined;

  constructor(o: FakeOptions = {}) {
    this.llenValue = o.llen ?? 0;
    this.llenErr = o.llenErr;
    this.pushErr = o.pushErr;
    this.setErr = o.setErr;
    this.delErr = o.delErr;
  }

  async llen(key: string): Promise<number> {
    this.commands.push("LLEN " + key);
    if (this.llenErr) throw this.llenErr;
    return this.llenValue;
  }

  async lpush(key: string, ...values: Buffer[]): Promise<number> {
    this.commands.push("LPUSH " + key);
    if (this.pushErr) throw this.pushErr;
    const list = this.pushed.get(key) ?? [];
    for (const v of values) {
      expect(Buffer.isBuffer(v)).toBe(true);
      list.push(v);
    }
    this.pushed.set(key, list);
    return list.length;
  }

  async set(key: string, value: string, mode: "EX", ttl: number, flag: "NX"): Promise<"OK" | null> {
    expect(mode).toBe("EX");
    expect(flag).toBe("NX");
    this.commands.push("SETNX " + key);
    if (this.setErr) throw this.setErr;
    if (this.keys.has(key)) return null;
    this.keys.set(key, value);
    this.ttls.set(key, ttl);
    return "OK";
  }

  async del(...names: string[]): Promise<number> {
    for (const n of names) {
      this.commands.push("DEL " + n);
      this.keys.delete(n);
    }
    if (this.delErr) throw this.delErr;
    return names.length;
  }

  queued(): Buffer[] {
    return this.pushed.get(QUEUE) ?? [];
  }
}

const CLOCK_MS = Date.UTC(2026, 10, 8, 12, 30, 45);
const clock = (): Date => new Date(CLOCK_MS);

function make(f: RedisClient, declared: string[] = ["add-note", "other-job"]): Enqueuer {
  return new Enqueuer(f, "myapp:", declared, { now: clock, log: () => {} });
}

async function refused(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (err) {
    return err;
  }
  throw new Error("expected a rejection");
}

describe("enqueue", () => {
  it("conformance 07 oversize enqueue is refused and writes nothing", async () => {
    const f = new FakeRedis();
    expect(await refused(make(f).enqueue("add-note", "a".repeat(MAX_ENVELOPE_BYTES)))).toBeInstanceOf(EnvelopeTooLarge);
    expect(f.commands.length).toBe(0);

    // The envelope around an empty string payload is the fixed overhead; fill the rest to exactly the cap.
    const probe = new FakeRedis();
    await make(probe).enqueue("add-note", "");
    const overhead = (probe.queued()[0] as Buffer).byteLength;
    const fit = MAX_ENVELOPE_BYTES - overhead;

    const exact = new FakeRedis();
    await make(exact).enqueue("add-note", "a".repeat(fit));
    expect((exact.queued()[0] as Buffer).byteLength).toBe(MAX_ENVELOPE_BYTES);

    const over = new FakeRedis();
    expect(await refused(make(over).enqueue("add-note", "a".repeat(fit + 1)))).toBeInstanceOf(EnvelopeTooLarge);
    expect(over.commands.length).toBe(0);
  });

  it("oversize is measured in utf8 bytes not characters", async () => {
    const f = new FakeRedis();
    expect(await refused(make(f).enqueue("add-note", "\u00e9".repeat(MAX_ENVELOPE_BYTES / 2)))).toBeInstanceOf(EnvelopeTooLarge);
    expect(f.commands.length).toBe(0);

    // Two-byte characters padded with ASCII to land exactly on the cap: accepted, and 65537 is refused.
    const probe = new FakeRedis();
    await make(probe).enqueue("add-note", "");
    const room = MAX_ENVELOPE_BYTES - (probe.queued()[0] as Buffer).byteLength;
    const exact = new FakeRedis();
    await make(exact).enqueue("add-note", "\u00e9".repeat(1000) + "a".repeat(room - 2000));
    expect((exact.queued()[0] as Buffer).byteLength).toBe(MAX_ENVELOPE_BYTES);
    const over = new FakeRedis();
    expect(await refused(make(over).enqueue("add-note", "\u00e9".repeat(1000) + "a".repeat(room - 2000 + 1)))).toBeInstanceOf(
      EnvelopeTooLarge,
    );
    expect(over.commands.length).toBe(0);
  });

  it("conformance 08 full queue is refused and writes nothing", async () => {
    expect(MAX_QUEUE_LEN).toBe(1000);
    for (const [n, wantFull] of [
      [999, false],
      [1000, true],
      [1001, true],
    ] as const) {
      const f = new FakeRedis({ llen: n });
      if (wantFull) {
        expect(await refused(make(f).enqueue("add-note"))).toBeInstanceOf(QueueFull);
        expect(f.pushed.size).toBe(0);
      } else {
        await make(f).enqueue("add-note");
        expect(f.queued().length).toBe(1);
      }
    }
  });

  it("conformance 09 undeclared job is refused before any redis command", async () => {
    const f = new FakeRedis();
    expect(await refused(make(f).enqueue("nope", { a: 1 }))).toBeInstanceOf(UndeclaredJob);
    expect(f.commands.length).toBe(0);
  });

  it("conformance 10 redis errors surface", async () => {
    const cases: Array<[string, FakeRedis, string]> = [
      ["OOM", new FakeRedis({ pushErr: new Error("OOM command not allowed when used memory > 'maxmemory'") }), "OOM"],
      ["NOPERM push", new FakeRedis({ pushErr: new Error("NOPERM this user has no permissions to access one of the keys") }), "NOPERM"],
      ["NOPERM llen", new FakeRedis({ llenErr: new Error("NOPERM this user has no permissions to run the 'llen' command") }), "NOPERM"],
      ["connection", new FakeRedis({ llenErr: new Error("connection refused") }), "connection"],
    ];
    for (const [name, f, keyword] of cases) {
      const err = await refused(make(f).enqueue("add-note"));
      expect((err as Error).message.includes(keyword), name).toBe(true);
      expect(f.pushed.size, name).toBe(0);
      // Never retried: one LLEN, and at most one LPUSH.
      expect(f.commands.filter((c) => c.startsWith("LLEN")).length, name).toBe(1);
      expect(f.commands.filter((c) => c.startsWith("LPUSH")).length, name).toBeLessThanOrEqual(1);
    }
    const cause = new Error("OOM x");
    expect(await refused(make(new FakeRedis({ pushErr: cause })).enqueue("add-note"))).toBe(cause);
  });

  it("conformance 11 envelope shape", async () => {
    const cases: Array<[string, unknown]> = [
      ['{"title":"hi"}', { title: "hi" }],
      ["null", null],
      ["[1,2]", [1, 2]],
    ];
    for (const [payloadText, value] of cases) {
      const f = new FakeRedis();
      const id = await make(f).enqueue("add-note", value);
      expect(f.queued().length).toBe(1);
      const body = (f.queued()[0] as Buffer).toString("utf8");
      expect(body).toBe(
        '{"v":1,"id":"' + id + '","job":"add-note","payload":' + payloadText + ',"enqueued_at":"2026-11-08T12:30:45Z"}',
      );
      const env = JSON.parse(body) as Record<string, unknown>;
      expect(Object.keys(env).join(",")).toBe("v,id,job,payload,enqueued_at");
      expect(env["v"]).toBe(1);
      expect(env["id"]).toBe(id);
      expect(ULID_RE.test(id)).toBe(true);
      // The id's timestamp part comes from the injected clock, not the wall clock.
      expect(id.slice(0, 10)).toBe(ulid.next(CLOCK_MS).slice(0, 10));
      expect(JOB_RE.test(env["job"] as string)).toBe(true);
    }
  });

  it("envelope bytes equal the go helper for html and non ascii", async () => {
    // Go: json encoder with SetEscapeHTML(false); fixture asserted literally (the id is the only varying part).
    const f = new FakeRedis();
    const id = await make(f).enqueue("add-note", { t: '<a href="x">&</a> \u00e9 \u65e5\u672c \u2028 \u2029' });
    const want =
      '{"v":1,"id":"' + id + '","job":"add-note","payload":{"t":"<a href=\\"x\\">&</a> \u00e9 \u65e5\u672c \\u2028 \\u2029"},' +
      '"enqueued_at":"2026-11-08T12:30:45Z"}';
    expect((f.queued()[0] as Buffer).equals(Buffer.from(want, "utf8"))).toBe(true);
  });

  it("html characters are not escaped so the size matches the runner", async () => {
    const f = new FakeRedis();
    await make(f).enqueue("add-note", "<".repeat(60000));
    expect((f.queued()[0] as Buffer).toString("utf8").includes("<".repeat(100))).toBe(true);
  });

  it("u2028 and u2029 are escaped", async () => {
    const f = new FakeRedis();
    await make(f).enqueue("add-note", "a\u2028b\u2029c");
    const body = (f.queued()[0] as Buffer).toString("utf8");
    expect(body.includes("a\\u2028b\\u2029c")).toBe(true);
    expect(body.includes("\u2028")).toBe(false);
    expect(body.includes("\u2029")).toBe(false);
  });

  it("each enqueue gets a new id", async () => {
    const f = new FakeRedis();
    const e = make(f);
    const a = await e.enqueue("add-note");
    const b = await e.enqueue("add-note");
    expect(a.length).toBe(26);
    expect(a === b).toBe(false);
  });

  it("conformance 12 no key outside the prefix is written", async () => {
    const f = new FakeRedis();
    const e = make(f);
    for (const job of ["add-note", "other-job"]) await e.enqueue(job);
    await e.enqueueUnique("add-note", "k1", HOUR);
    await e.enqueueUnique("other-job", "k2", HOUR);
    for (const c of f.commands) {
      expect(c.endsWith(" " + QUEUE) || c.includes(" myapp:jobs:dedupe:"), c).toBe(true);
    }
    expect(f.commands.filter((c) => c.startsWith("LPUSH")).length).toBe(4);
    expect([...f.keys.keys()].sort().join(",")).toBe("myapp:jobs:dedupe:add-note:k1,myapp:jobs:dedupe:other-job:k2");
  });

  it("payload that cannot be encoded writes nothing", async () => {
    const circular: Record<string, unknown> = {};
    circular["self"] = circular;
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, { n: Number.NaN }, 10n, circular, () => 1]) {
      const f = new FakeRedis();
      expect(await refused(make(f).enqueue("add-note", bad))).toBeInstanceOf(EnqueueError);
      expect(f.commands.length).toBe(0);
    }
  });

  it("new enqueuer fails closed", async () => {
    const f = new FakeRedis();
    expect(() => new Enqueuer(null, "a:", [])).toThrow(EnqueueError);
    for (const p of ["", "a", "a:b:", ":", "a b:", "a:\n"]) {
      expect(() => new Enqueuer(f, p, []), JSON.stringify(p)).toThrow(ConfigError);
    }
    expect(() => new Enqueuer(f, "a:", ["Bad Name"])).toThrow(EnqueueError);
    const e = new Enqueuer(f, "a:", []);
    expect(await refused(e.enqueue("x"))).toBeInstanceOf(UndeclaredJob);
    expect(f.commands.length).toBe(0);
  });

  it("new redis client options", () => {
    const client = newRedis({ redisHost: "redis", redisPort: 6379, redisUser: "u", redisPassword: "p" });
    try {
      const o = client.options;
      expect(o.host).toBe("redis");
      expect(o.port).toBe(6379);
      expect(o.username).toBe("u");
      expect(o.password).toBe("p");
      expect(o.lazyConnect).toBe(true);
      expect(o.enableOfflineQueue).toBe(false);
      expect(o.maxRetriesPerRequest).toBe(0);
      expect(o.autoResendUnfulfilledCommands).toBe(false);
      expect(o.connectTimeout).toBe(2000);
      expect(o.commandTimeout).toBe(5000);
      expect(o.keyPrefix === undefined || o.keyPrefix === "").toBe(true);
      expect(client.status).toBe("wait");
    } finally {
      client.disconnect();
    }
  });

  it("new redis error listener logs the class once per window and nothing sensitive", () => {
    class ConnectionBroke extends Error {}
    let now = 1_000_000;
    const lines: string[] = [];
    const client = newRedis(
      { redisHost: "secret-host", redisPort: 6379, redisUser: "u", redisPassword: "secret-pw" },
      { clock: () => now, log: (l) => lines.push(l) },
    );
    try {
      const fail = (): void => {
        client.emit("error", new ConnectionBroke("connect ECONNREFUSED secret-host:6379 password secret-pw"));
      };
      for (let i = 0; i < 5; i++) fail();
      expect(lines.length).toBe(1);
      expect((lines[0] as string).includes("ConnectionBroke")).toBe(true);
      now += ERROR_LOG_WINDOW_MS - 1;
      fail();
      expect(lines.length).toBe(1);
      now += 1;
      fail();
      expect(lines.length).toBe(2);
      for (const l of lines) {
        expect(l.includes("secret-host")).toBe(false);
        expect(l.includes("secret-pw")).toBe(false);
      }
    } finally {
      client.disconnect();
    }
  });
});

describe("enqueueUnique", () => {
  it("enqueue unique queues once for the same key", async () => {
    const f = new FakeRedis();
    const e = make(f);
    const id = await e.enqueueUnique("add-note", "rem-1", 20 * HOUR, { a: 1 });
    expect(id !== null && ULID_RE.test(id)).toBe(true);
    expect(f.keys.get(DEDUPE)).toBe(id);
    expect(f.ttls.get(DEDUPE)).toBe(20 * HOUR);
    expect(await e.enqueueUnique("add-note", "rem-1", 20 * HOUR, { a: 1 })).toBeNull();
    expect(f.queued().length).toBe(1);
    expect(await e.enqueueUnique("add-note", "rem-2", HOUR)).not.toBeNull();
    expect(await e.enqueueUnique("other-job", "rem-1", HOUR)).not.toBeNull();
    for (const c of f.commands) expect(c.includes(" myapp:"), c).toBe(true);
  });

  it("enqueue unique full queue stores no key", async () => {
    const f = new FakeRedis({ llen: MAX_QUEUE_LEN });
    expect(await refused(make(f).enqueueUnique("add-note", "rem-1", HOUR))).toBeInstanceOf(QueueFull);
    expect(f.keys.size).toBe(0);
    expect(f.pushed.size).toBe(0);
    expect(f.commands.some((c) => c.startsWith("SETNX"))).toBe(false);
  });

  it("enqueue unique lpush failure deletes the key", async () => {
    const f = new FakeRedis({ pushErr: new Error("OOM x") });
    expect(((await refused(make(f).enqueueUnique("add-note", "rem-1", HOUR))) as Error).message).toBe("OOM x");
    expect(f.keys.has(DEDUPE)).toBe(false);
    expect(f.commands.filter((c) => c === "DEL " + DEDUPE).length).toBe(1);
    // A retry on a healthy Redis can enqueue again.
    f.pushErr = undefined;
    expect(await make(f).enqueueUnique("add-note", "rem-1", HOUR)).not.toBeNull();
    // A failing cleanup still surfaces the LPUSH error, not the DEL error.
    const g = new FakeRedis({ pushErr: new Error("OOM y"), delErr: new Error("DEL broke") });
    expect(((await refused(make(g).enqueueUnique("add-note", "rem-1", HOUR))) as Error).message).toBe("OOM y");
  });

  it("enqueue unique refuses bad input before any redis command", async () => {
    const cases: Array<[string, string, string, number, unknown]> = [
      ["undeclared job", "nope", "k", HOUR, UndeclaredJob],
      ["empty key", "add-note", "", HOUR, InvalidDedupeKey],
      ["space in key", "add-note", "a b", HOUR, InvalidDedupeKey],
      ["glob in key", "add-note", "a*", HOUR, InvalidDedupeKey],
      ["trailing newline", "add-note", "a\n", HOUR, InvalidDedupeKey],
      ["long key", "add-note", "a".repeat(129), HOUR, InvalidDedupeKey],
      ["zero ttl", "add-note", "k", 0, InvalidDedupeKey],
      ["negative ttl", "add-note", "k", -1, InvalidDedupeKey],
      ["ttl too long", "add-note", "k", 7 * 24 * HOUR + 1, InvalidDedupeKey],
      ["nan ttl", "add-note", "k", Number.NaN, InvalidDedupeKey],
      ["float ttl", "add-note", "k", 1.5, InvalidDedupeKey],
      ["undeclared job wins over a bad key", "nope", "a b", 0, UndeclaredJob],
    ];
    for (const [name, job, key, ttl, want] of cases) {
      const f = new FakeRedis();
      const err = await refused(make(f).enqueueUnique(job, key, ttl));
      expect(err instanceof (want as typeof Error), name).toBe(true);
      expect(f.commands.length, name).toBe(0);
    }
    for (const [key, ttl] of [
      ["a", 1],
      ["A".repeat(128), 7 * 24 * HOUR],
      ["A.b_c:d-e", HOUR],
    ] as const) {
      expect(await make(new FakeRedis()).enqueueUnique("add-note", key, ttl), key).not.toBeNull();
    }
  });

  it("enqueue unique oversize and set error store nothing", async () => {
    const f = new FakeRedis();
    expect(await refused(make(f).enqueueUnique("add-note", "k", HOUR, "a".repeat(MAX_ENVELOPE_BYTES)))).toBeInstanceOf(EnvelopeTooLarge);
    expect(f.commands.length).toBe(0);
    const g = new FakeRedis({ setErr: new Error("NOPERM nope") });
    expect(((await refused(make(g).enqueueUnique("add-note", "k", HOUR))) as Error).message).toBe("NOPERM nope");
    expect(g.pushed.size).toBe(0);
  });
});

describe("ulid", () => {
  it("ulid format and ordering", () => {
    const a = ulid.next(1_700_000_000_000);
    expect(ULID_RE.test(a)).toBe(true);
    expect(ulid.next(0).slice(0, 10)).toBe("0".repeat(10));
    expect(ulid.next(2 ** 48 - 1).slice(0, 10)).toBe("7ZZZZZZZZZ");
    // 1_700_000_000_000 ms = 0x018BCFE56800 -> Crockford base32 "01HF7YAT00" (known vector).
    expect(a.slice(0, 10)).toBe("01HF7YAT00");
    expect(ulid.next(1_700_000_000_001).slice(0, 10) > a.slice(0, 10)).toBe(true);
    expect(ulid.next(5) === ulid.next(5)).toBe(false);
    expect(() => ulid.next(2 ** 48)).toThrow(RangeError);
    expect(() => ulid.next(-1)).toThrow(RangeError);
    expect(ULID_RE.test(ulid.next())).toBe(true);
  });
});
