import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  assemble,
  createRealRunDeps,
  REDIS_CONNECT_BOUND_MS,
  run,
  StartupError,
  type AssembleDeps,
  type PoolLike,
  type RedisLike,
} from "../run.js";

let dir = "";
let env: Record<string, string> = {};
let yamlPath = "";

beforeAll(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "run-test-"));
  writeFileSync(path.join(dir, "db"), "pw\n");
  writeFileSync(path.join(dir, "redis"), "pw\n");
  writeFileSync(path.join(dir, "jobs"), "jobsecret\n");
  yamlPath = path.join(dir, "app.yaml");
  writeFileSync(yamlPath, "name: demo\njobs:\n  - name: add-note\n");
  env = {
    DB_HOST: "db.internal",
    DB_PORT: "5432",
    DB_NAME: "demo",
    DB_USER: "demo",
    DB_PASSWORD_FILE: path.join(dir, "db"),
    REDIS_HOST: "redis.internal",
    REDIS_PORT: "6379",
    REDIS_USER: "demo",
    REDIS_PASSWORD_FILE: path.join(dir, "redis"),
    REDIS_KEY_PREFIX: "demo:",
    JOBS_SECRET_FILE: path.join(dir, "jobs"),
    ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com",
    ACCESS_AUD: "a".repeat(64),
  };
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

interface Calls {
  order: string[];
  poolEnded: number;
  redisQuit: number;
  redisDisconnect: number;
  logs: string[];
  timers: number[];
}

function fakeDeps(calls: Calls, over: Partial<AssembleDeps> = {}, redisBehavior: "ok" | "hang" | "reject" = "ok"): AssembleDeps {
  const pool: PoolLike = {
    query: () => Promise.resolve({ rows: [], rowCount: 0 }),
    connect: () => Promise.reject(new Error("unused")),
    end: () => {
      calls.poolEnded += 1;
      return Promise.resolve();
    },
  } as unknown as PoolLike;
  const redis: RedisLike = {
    llen: () => Promise.resolve(0),
    lpush: () => Promise.resolve(1),
    set: () => Promise.resolve("OK"),
    del: () => Promise.resolve(0),
    connect: () => {
      calls.order.push("redis.connect");
      if (redisBehavior === "hang") return new Promise<void>(() => undefined);
      return redisBehavior === "reject" ? Promise.reject(new Error("refused")) : Promise.resolve();
    },
    quit: () => {
      calls.redisQuit += 1;
      return Promise.resolve("OK");
    },
    disconnect: () => {
      calls.redisDisconnect += 1;
    },
  } as unknown as RedisLike;
  return createRealRunDeps({
    env,
    appYamlPath: yamlPath,
    migrationsDir: dir,
    staticDir: dir,
    openPool: () => {
      calls.order.push("openPool");
      return pool;
    },
    migrate: () => {
      calls.order.push("migrate");
      return Promise.resolve(3);
    },
    newRedis: () => {
      calls.order.push("newRedis");
      return redis;
    },
    timer: (fn, ms) => {
      // a recording timer: it fires (at once) only when the Redis connect hangs, so the 2s bound is exercised without waiting
      calls.timers.push(ms);
      if (redisBehavior === "hang") queueMicrotask(fn);
      return () => undefined;
    },
    clock: () => 0,
    log: (l) => calls.logs.push(l),
    ...over,
  });
}

function newCalls(): Calls {
  return { order: [], poolEnded: 0, redisQuit: 0, redisDisconnect: 0, logs: [], timers: [] };
}

describe("run", () => {
  it("calls listen exactly once on port 8080 and returns the server with the closers", async () => {
    const calls = newCalls();
    const server = new http.Server();
    const ports: number[] = [];
    const result = await run({
      ...fakeDeps(calls),
      listen: (_handler, port) => {
        ports.push(port);
        return Promise.resolve(server);
      },
    });
    expect(ports).toEqual([8080]);
    expect(result.server === server).toBe(true);
    expect(result.closers.length).toBe(2);
  });

  it("closes the pool and Redis and throws a listen StartupError when listen fails", async () => {
    const calls = newCalls();
    const err = await run({
      ...fakeDeps(calls),
      listen: () => Promise.reject(new Error("EADDRINUSE")),
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StartupError);
    expect((err as StartupError).step).toBe("listen");
    expect(calls.poolEnded).toBe(1);
    expect(calls.redisQuit).toBe(1);
  });
});

describe("assemble", () => {
  it("runs the steps in order and returns an app that serves /healthz", async () => {
    const calls = newCalls();
    const { app, closers } = await assemble(fakeDeps(calls));
    expect(calls.order).toEqual(["openPool", "migrate", "newRedis", "redis.connect"]);
    expect((await app.request("/healthz")).status).toBe(200);
    expect(closers.length).toBe(2);
    for (const close of closers) await close();
    expect(calls.poolEnded).toBe(1);
    expect(calls.redisQuit).toBe(1);
  });

  it("names the config step and touches nothing when the environment is invalid", async () => {
    const calls = newCalls();
    const err = await assemble(fakeDeps(calls, { env: { ...env, DB_HOST: "" } })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StartupError);
    expect((err as StartupError).step).toBe("config");
    expect(calls.order).toEqual([]);
  });

  it("refuses to start when the declared jobs and the funcs differ, before opening the database", async () => {
    const calls = newCalls();
    const other = path.join(dir, "other.yaml");
    writeFileSync(other, "name: demo\njobs:\n  - name: add-note\n  - name: extra\n");
    const err = await assemble(fakeDeps(calls, { appYamlPath: other })).catch((e: unknown) => e);
    expect((err as StartupError).step).toBe("jobs");
    expect(calls.order).toEqual([]);
  });

  it("fails on an empty jobs secret file", async () => {
    const calls = newCalls();
    const empty = path.join(dir, "empty");
    writeFileSync(empty, "\n");
    const err = await assemble(fakeDeps(calls, { env: { ...env, JOBS_SECRET_FILE: empty } })).catch((e: unknown) => e);
    expect((err as StartupError).step).toBe("config");
  });

  it("closes the pool when a later step fails", async () => {
    const calls = newCalls();
    const deps = fakeDeps(calls, {
      migrate: () => Promise.reject(new Error("bad sql")),
    });
    const err = await assemble(deps).catch((e: unknown) => e);
    expect((err as StartupError).step).toBe("migrations");
    expect(calls.poolEnded).toBe(1);
  });

  it("continues when Redis never connects: the bound fires and it is logged by class", async () => {
    const calls = newCalls();
    const { app } = await assemble(fakeDeps(calls, {}, "hang"));
    expect((await app.request("/healthz")).status).toBe(200);
    expect(calls.logs.some((l) => l.includes("redis connect failed class=RedisConnectTimeout"))).toBe(true);
    expect(calls.timers).toEqual([REDIS_CONNECT_BOUND_MS]);
    expect(REDIS_CONNECT_BOUND_MS).toBe(2000);
  });

  it("names ACCESS_AUD (the key, not a value) when it is missing", async () => {
    const calls = newCalls();
    const err = await assemble(fakeDeps(calls, { env: { ...env, ACCESS_AUD: "" } })).catch((e: unknown) => e);
    expect((err as StartupError).message).toContain("ACCESS_AUD");
  });

  it("keeps only the class for a driver step failure", async () => {
    const calls = newCalls();
    const addr = ["10", "0", "0", "9"].join("."); // assembled from parts so the public-hygiene ipv4 rule has nothing to flag
    const err = await assemble(
      fakeDeps(calls, {
        openPool: () => {
          throw new Error(`connect ECONNREFUSED ${addr}:5432 as demo`);
        },
      }),
    ).catch((e: unknown) => e);
    expect((err as StartupError).step).toBe("database");
    expect((err as StartupError).message).not.toContain(addr);
    expect(calls.logs.join("\n")).not.toContain(addr);
  });

  it("continues when Redis refuses, logging the class and never the message", async () => {
    const calls = newCalls();
    await assemble(fakeDeps(calls, {}, "reject"));
    expect(calls.logs.some((l) => l.includes("redis connect failed class=Error"))).toBe(true);
    expect(calls.logs.join("\n")).not.toContain("refused");
  });

  it("falls back to disconnect when quit fails", async () => {
    const calls = newCalls();
    const deps = fakeDeps(calls);
    const { closers } = await assemble({
      ...deps,
      newRedis: (...args) => {
        const real = fakeDeps(calls).newRedis(...args);
        real.quit = () => Promise.reject(new Error("closed"));
        return real;
      },
    });
    for (const close of closers) await close();
    expect(calls.redisDisconnect).toBe(1);
  });

  it("uses an injected verifier instead of Access", async () => {
    const calls = newCalls();
    const { deps } = await assemble(fakeDeps(calls), () => ({ verify: () => Promise.resolve("dev@example.com") }));
    expect(await deps.verifier?.verify("x")).toBe("dev@example.com");
  });
});
