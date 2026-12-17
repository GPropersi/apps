import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigError, load } from "../config.js";

// Distinctive values, so a leak into an error or a print is unmistakable.
const SECRET_DB = "db-pass-SENTINEL-1";
const SECRET_REDIS = "redis-pass-SENTINEL-2";
const SECRET_JOBS = "jobs-secret-SENTINEL-3";
const TEAM = "acme.cloudflareaccess.com";
const AUD = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

const KEYS = [
  "DB_HOST",
  "DB_PORT",
  "DB_NAME",
  "DB_USER",
  "DB_PASSWORD_FILE",
  "REDIS_HOST",
  "REDIS_PORT",
  "REDIS_USER",
  "REDIS_PASSWORD_FILE",
  "REDIS_KEY_PREFIX",
  "JOBS_SECRET_FILE",
  "ACCESS_TEAM_DOMAIN",
  "ACCESS_AUD",
];

let dir = "";
let env: Record<string, string> = {};

function write(name: string, content: string): string {
  const p = join(dir, name);
  writeFileSync(p, content, "utf8");
  return p;
}

function problemsOf(e: Record<string, string | undefined>): ConfigError {
  try {
    load(e);
  } catch (err) {
    if (err instanceof ConfigError) return err;
    throw err;
  }
  throw new Error("load did not throw");
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cfgtest-"));
  env = {
    DB_HOST: "pg.internal",
    DB_PORT: "5432",
    DB_NAME: "my_app",
    DB_USER: "my_app",
    DB_PASSWORD_FILE: write("db-password", SECRET_DB + "\n"),
    REDIS_HOST: "redis.internal",
    REDIS_PORT: "6379",
    REDIS_USER: "my-app",
    REDIS_PASSWORD_FILE: write("redis-password", SECRET_REDIS + "\n"),
    REDIS_KEY_PREFIX: "my-app:",
    JOBS_SECRET_FILE: write("jobs-secret", SECRET_JOBS),
    ACCESS_TEAM_DOMAIN: TEAM,
    ACCESS_AUD: AUD,
  };
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("config", () => {
  it("loadValid", () => {
    const c = load(env);
    expect(c.dbHost).toBe("pg.internal");
    expect(c.dbPort).toBe(5432);
    expect(c.dbName).toBe("my_app");
    expect(c.redisPort).toBe(6379);
    expect(c.redisKeyPrefix).toBe("my-app:");
    // Exactly one trailing newline is stripped.
    expect(c.dbPassword).toBe(SECRET_DB);
    expect(c.redisPassword).toBe(SECRET_REDIS);
    expect(c.jobsSecret).toBe(SECRET_JOBS);
    expect(Object.isFrozen(c)).toBe(true);
  });

  it("loadStripsOnlyOneNewline", () => {
    writeFileSync(env["DB_PASSWORD_FILE"] as string, "pw\n\n", "utf8");
    expect(load(env).dbPassword).toBe("pw\n");
  });

  it.each(KEYS)("loadMissingKeyIsNamed %s", (key) => {
    delete env[key];
    const e = problemsOf(env);
    expect(e.problems.some((p) => p.startsWith(key + " "))).toBe(true);
    expect(e.message.includes(key)).toBe(true);
  });

  it.each([
    ["DB_HOST", "bad host/leak-SENTINEL"],
    ["DB_PORT", "99999-leak-SENTINEL"],
    ["DB_NAME", "has space leak-SENTINEL"],
    ["REDIS_PORT", "0"],
    ["REDIS_KEY_PREFIX", "no-colon-leak-SENTINEL"],
    ["ACCESS_TEAM_DOMAIN", "evil.example.com-leak-SENTINEL"],
    ["ACCESS_AUD", "not-hex-leak-SENTINEL"],
    ["JOBS_SECRET_FILE", "relative/leak-SENTINEL"],
  ])("loadInvalidValuesNameTheKeyNeverTheValue %s", (key, val) => {
    env[key as string] = val as string;
    const e = problemsOf(env);
    expect(e.message.includes(key as string)).toBe(true);
    expect(e.message.includes("leak-SENTINEL")).toBe(false);
    expect(JSON.stringify(e.problems).includes("leak-SENTINEL")).toBe(false);
  });

  it("portBoundsAreInclusive", () => {
    env["DB_PORT"] = "65535";
    expect(load(env).dbPort).toBe(65535);
    env["DB_PORT"] = "65536";
    expect(problemsOf(env).problems.length).toBe(1);
  });

  it("unreadableSecretFile", () => {
    env["DB_PASSWORD_FILE"] = join(dir, "absent");
    const e = problemsOf(env);
    expect(e.message.includes("DB_PASSWORD_FILE names a file that cannot be read")).toBe(true);
    expect(e.message.includes(dir)).toBe(false);
  });

  it("nonUtf8SecretFileIsUnreadable", () => {
    writeFileSync(env["JOBS_SECRET_FILE"] as string, Buffer.from([0xff, 0xfe, 0x41]));
    expect(problemsOf(env).message.includes("JOBS_SECRET_FILE names a file that cannot be read")).toBe(true);
  });

  it("secretKeepsALeadingByteOrderMark", () => {
    writeFileSync(env["DB_PASSWORD_FILE"] as string, Buffer.from([0xef, 0xbb, 0xbf, 0x70, 0x77]));
    expect(load(env).dbPassword).toBe("﻿pw");
  });

  it("directoryAsSecretFileIsUnreadable", () => {
    env["DB_PASSWORD_FILE"] = dir;
    expect(problemsOf(env).message.includes("DB_PASSWORD_FILE names a file that cannot be read")).toBe(true);
  });

  it("emptySecretFile", () => {
    writeFileSync(env["JOBS_SECRET_FILE"] as string, "\n", "utf8");
    expect(problemsOf(env).message.includes("JOBS_SECRET_FILE names an empty file")).toBe(true);
  });

  it("everyProblemIsReported", () => {
    const e = problemsOf({});
    for (const key of KEYS) expect(e.message.includes(key)).toBe(true);
    expect(e.problems.length).toBe(KEYS.length);
  });

  it("configNeverPrintsValues", () => {
    const c = load(env);
    const printed = [inspect(c), String(c), `${c}`, JSON.stringify(c), JSON.stringify({ c }), inspect({ nested: c })].join("|");
    for (const v of [SECRET_DB, SECRET_REDIS, SECRET_JOBS, "pg.internal", AUD]) {
      expect(printed.includes(v)).toBe(false);
    }

    env["DB_HOST"] = "pg.internal bad";
    delete env["ACCESS_AUD"];
    const e = problemsOf(env);
    const text = e.message + inspect(e) + JSON.stringify(e.problems);
    for (const v of [SECRET_DB, SECRET_REDIS, SECRET_JOBS, "pg.internal", AUD, env["DB_PASSWORD_FILE"] as string]) {
      expect(text.includes(v)).toBe(false);
    }
  });

  it("loadReadsTheProcessEnvironment", () => {
    const saved = { ...process.env };
    try {
      for (const [k, v] of Object.entries(env)) process.env[k] = v;
      expect(load().dbHost).toBe("pg.internal");
      process.env["DB_HOST"] = "";
      expect(() => load()).toThrow(ConfigError);
    } finally {
      for (const k of KEYS) {
        const old = saved[k];
        if (old === undefined) delete process.env[k];
        else process.env[k] = old;
      }
    }
  });
});
