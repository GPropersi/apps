import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type pg from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Config } from "../config.js";
import { MigrationError, migrate, openPool } from "../db.js";
import type { MigrateClient, MigratePool } from "../db.js";

class FakeClient implements MigrateClient {
  readonly sql: string[] = [];
  readonly releases: boolean[] = [];
  applied: string[] = [];
  failOn: (sql: string) => Error | null = () => null;
  hangOn: (sql: string) => boolean = () => false;
  hung: Promise<void>;
  markHung: () => void = () => undefined;

  constructor(applied: string[] = []) {
    this.applied = applied;
    this.hung = new Promise<void>((resolve) => {
      this.markHung = resolve;
    });
  }

  async query(sql: string, values?: unknown[]): Promise<{ rows: unknown[] }> {
    this.sql.push(sql);
    if (this.hangOn(sql)) {
      this.markHung();
      return new Promise<never>(() => undefined); // never settles
    }
    const err = this.failOn(sql);
    if (err !== null) throw err;
    if (sql.startsWith("SELECT version")) return { rows: this.applied.map((version) => ({ version })) };
    if (sql.startsWith("INSERT INTO schema_migrations")) this.applied.push(String(values?.[0]));
    return { rows: [] };
  }

  release(destroy?: boolean): void {
    this.releases.push(destroy === true);
  }
}

function poolOf(client: FakeClient): MigratePool & { connects: number } {
  const pool = {
    connects: 0,
    connect(): Promise<MigrateClient> {
      pool.connects += 1;
      return Promise.resolve(client);
    },
  };
  return pool;
}

/** A timer whose callbacks the test fires by hand. */
function fakeTimer(): { timer: (fn: () => void, ms: number) => () => void; fire(): void; armed: number[]; cancelled: number } {
  const fns: Array<() => void> = [];
  const state = {
    armed: [] as number[],
    cancelled: 0,
    timer(fn: () => void, ms: number): () => void {
      fns.push(fn);
      state.armed.push(ms);
      return () => {
        state.cancelled += 1;
      };
    },
    fire(): void {
      for (const fn of fns) fn();
    },
  };
  return state;
}

let dir = "";

function write(name: string, body: string): void {
  writeFileSync(join(dir, name), body);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "migrate-"));
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("migrate", () => {
  it("appliesVersionsInOrderSkippingApplied", async () => {
    write("00003_c.sql", "SQL-C;");
    write("00001_a.sql", "SQL-A;");
    write("00002_b.sql", "SQL-B;");
    write("README.md", "ignored");
    const client = new FakeClient(["00001"]);
    const applied = await migrate(poolOf(client), dir);
    expect(applied).toBe(2);
    const ran = client.sql.filter((s) => s.startsWith("SQL-"));
    expect(ran.join(",")).toBe("SQL-B;,SQL-C;");
    expect(client.applied.join(",")).toBe("00001,00002,00003");
    expect(client.releases.join(",")).toBe("false");
  });

  it("neverAppliesAFileTwiceAcrossTwoRuns", async () => {
    write("00001_a.sql", "SQL-A;");
    write("00002_b.sql", "SQL-B;");
    const client = new FakeClient();
    expect(await migrate(poolOf(client), dir)).toBe(2);
    expect(await migrate(poolOf(client), dir)).toBe(0);
    expect(client.sql.filter((s) => s === "SQL-A;").length).toBe(1);
    expect(client.sql.filter((s) => s === "SQL-B;").length).toBe(1);
  });

  it("eachFileRunsInItsOwnTransaction", async () => {
    write("00001_a.sql", "SQL-A;");
    write("00002_b.sql", "SQL-B;");
    const client = new FakeClient();
    await migrate(poolOf(client), dir);
    const tail = client.sql.slice(client.sql.indexOf("SQL-A;") - 1);
    expect(tail.map((s) => (s.startsWith("INSERT") ? "INSERT" : s)).join("|")).toBe(
      "BEGIN|SQL-A;|INSERT|COMMIT|BEGIN|SQL-B;|INSERT|COMMIT",
    );
  });

  it("aFailingFileRollsBackAndNamesTheVersion", async () => {
    write("00001_a.sql", "SQL-A;");
    write("00002_b.sql", "SQL-B;");
    write("00003_c.sql", "SQL-C;");
    const client = new FakeClient();
    client.failOn = (sql) => (sql === "SQL-B;" ? new Error("syntax error") : null);
    await expect(migrate(poolOf(client), dir)).rejects.toThrow(/migration 00002 failed/);
    expect(client.sql.includes("ROLLBACK")).toBe(true);
    expect(client.sql.includes("SQL-C;")).toBe(false);
    expect(client.sql.filter((s) => s === "COMMIT").length).toBe(3); // bookkeeping x2 and 00001 only
    expect(client.applied.join(",")).toBe("00001");
    expect(client.releases.join(",")).toBe("false");
  });

  it("aFailedRollbackDestroysTheConnection", async () => {
    write("00001_a.sql", "SQL-A;");
    const client = new FakeClient();
    client.failOn = (sql) => {
      if (sql === "SQL-A;") return new Error("boom");
      if (sql === "ROLLBACK") return new Error("gone");
      return null;
    };
    await expect(migrate(poolOf(client), dir)).rejects.toThrow(/migration 00001 failed/);
    expect(client.releases.join(",")).toBe("true");
  });

  it("refusesADuplicateVersion", async () => {
    write("00001_a.sql", "SQL-A;");
    write("00001_b.sql", "SQL-B;");
    const pool = poolOf(new FakeClient());
    await expect(migrate(pool, dir)).rejects.toThrow(/share a version/);
    expect(pool.connects).toBe(0);
  });

  it("refusesABadlyNamedFileAndAMissingDirectory", async () => {
    write("1_a.sql", "SQL-A;");
    await expect(migrate(poolOf(new FakeClient()), dir)).rejects.toBeInstanceOf(MigrationError);
    await expect(migrate(poolOf(new FakeClient()), join(dir, "missing"))).rejects.toThrow(/cannot read the migrations directory/);
  });

  it("emitsNoSessionStateOrNamedStatements", async () => {
    write("00001_a.sql", "CREATE TABLE a (id int);");
    const seen: Array<{ sql: string; values?: unknown[] }> = [];
    const client = new FakeClient();
    const original = client.query.bind(client);
    client.query = (sql: string, values?: unknown[]) => {
      seen.push({ sql, values });
      return original(sql, values);
    };
    await migrate(poolOf(client), dir);
    for (const { sql } of seen) {
      expect(/^\s*(SET|LISTEN|PREPARE)\b/i.test(sql), sql).toBe(false);
      expect(sql.toLowerCase().includes("pg_advisory_lock("), sql).toBe(false);
    }
    // Named (prepared) statements are impossible by construction: MigrateClient.query takes a SQL string only.
  });

  it("aTimeoutDestroysTheConnectionAndNamesTheVersionInFlight", async () => {
    write("00001_a.sql", "SQL-A;");
    write("00002_b.sql", "SQL-B;");
    const client = new FakeClient();
    client.hangOn = (sql) => sql === "SQL-B;";
    const t = fakeTimer();
    const run = migrate(poolOf(client), dir, { timeoutMs: 1234, timer: t.timer });
    const outcome = run.then(
      () => "resolved",
      (e: unknown) => e,
    );
    await client.hung;
    expect(t.armed.join(",")).toBe("1234");
    t.fire();
    const err = await outcome;
    expect(err).toBeInstanceOf(MigrationError);
    expect(String((err as Error).message)).toContain("00002");
    expect(client.releases.join(",")).toBe("true");
    expect(client.sql.includes("ROLLBACK")).toBe(false); // the server aborts on disconnect; nothing more is sent
    expect(t.cancelled).toBe(1);
  });

  it("aLateRejectionAfterATimeoutIsNotReportedAsAFailure", async () => {
    write("00001_a.sql", "SQL-A;");
    const client = new FakeClient();
    let rejectHung: (e: Error) => void = () => undefined;
    const original = client.query.bind(client);
    client.query = (sql: string, values?: unknown[]) =>
      sql === "SQL-A;"
        ? new Promise<{ rows: unknown[] }>((_, reject) => {
            rejectHung = reject;
            client.markHung();
          })
        : original(sql, values);
    const t = fakeTimer();
    const outcome = migrate(poolOf(client), dir, { timer: t.timer }).then(
      () => "resolved",
      (e: unknown) => e,
    );
    await client.hung;
    t.fire();
    expect(await outcome).toBeInstanceOf(MigrationError);
    rejectHung(new Error("Connection terminated")); // what pg does when the client is destroyed
    await new Promise((r) => setImmediate(r));
    const logged = vi.mocked(console.error).mock.calls.map((c) => String(c[0])).join("\n");
    expect(logged.includes("bookkeeping failed")).toBe(false);
    expect(client.releases.join(",")).toBe("true");
  });

  it("aCheckoutFailureIsWrappedAndLoggedByClass", async () => {
    write("00001_a.sql", "SQL-A;");
    const pool: MigratePool = { connect: () => Promise.reject(new TypeError("pg secret")) };
    await expect(migrate(pool, dir)).rejects.toThrow("migration pool checkout failed: TypeError");
  });

  it("aTimeoutDuringBookkeepingStillDestroysTheConnection", async () => {
    write("00001_a.sql", "SQL-A;");
    const client = new FakeClient();
    client.hangOn = (sql) => sql.startsWith("CREATE TABLE IF NOT EXISTS schema_migrations");
    const t = fakeTimer();
    const outcome = migrate(poolOf(client), dir, { timer: t.timer }).then(
      () => "resolved",
      (e: unknown) => e,
    );
    await client.hung;
    expect(t.armed.join(",")).toBe("60000");
    t.fire();
    const err = await outcome;
    expect(err).toBeInstanceOf(MigrationError);
    expect(client.releases.join(",")).toBe("true");
  });

  it("aRunThatFinishesCancelsItsTimerAndKeepsTheConnection", async () => {
    write("00001_a.sql", "SQL-A;");
    const client = new FakeClient();
    const t = fakeTimer();
    await migrate(poolOf(client), dir, { timer: t.timer });
    expect(t.cancelled).toBe(1);
    expect(client.releases.join(",")).toBe("false");
  });
});

describe("openPool", () => {
  it("returnsAPoolTheMigrationRunnerAccepts", () => {
    // Compile-time check: a real pg.Pool must stay assignable to MigratePool (tsc fails on drift).
    const p: MigratePool = {} as pg.Pool;
    expect(typeof p).toBe("object");
  });

  it("usesTheSmallPoolOptionsAndAttachesAnErrorListener", async () => {
    const cfg = new Config({
      dbHost: "db.internal",
      dbPort: 5432,
      dbName: "app",
      dbUser: "app",
      dbPassword: "pw-not-printed",
      redisHost: "r",
      redisPort: 6379,
      redisUser: "u",
      redisPassword: "x",
      redisKeyPrefix: "app:",
      jobsSecret: "s",
      accessTeamDomain: "t.cloudflareaccess.com",
      accessAud: "0".repeat(64),
    });
    const pool = openPool(cfg);
    try {
      const options = (pool as unknown as { options: Record<string, unknown> }).options;
      expect(options.max).toBe(2);
      expect(options.connectionTimeoutMillis).toBe(5000);
      expect(options.idleTimeoutMillis).toBe(30000);
      expect(options.ssl).toBe(false);
      expect(pool.listenerCount("error")).toBe(1);
      // An emitted pool error is logged by class and never thrown; the password is never printed.
      pool.emit("error", new TypeError("secret detail pw-not-printed"));
      const logged = vi.mocked(console.error).mock.calls.map((c) => String(c[0])).join("\n");
      expect(logged).toContain("TypeError");
      expect(logged.includes("pw-not-printed")).toBe(false);
    } finally {
      await pool.end();
    }
  });
});
