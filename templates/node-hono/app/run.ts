// The startup sequence (fastapi-react `run.py`, go-react `run.go`): every step before the listener, in order, and any
// failure rejects with a StartupError naming the step (the entry exits non-zero, so the deploy health check fails and
// the old container is restored).
//
// Order: zone, config, declared jobs + verifyJobs, jobs handler (an empty secret is an error), Postgres pool,
// migrations, Access verifier, Redis client + enqueuer (a bounded connect that never blocks startup), then listen.
// Nothing before the listener touches the database until the jobs check has passed. `run` creates no server: the entry
// owns the drain state a real server must be built with, so it hands `run` a `listen`.
import { existsSync } from "node:fs";
import type { Server } from "node:http";
import path from "node:path";

import { getRequestListener } from "@hono/node-server";
import type { Hono } from "hono";

import { AccessVerifier } from "../appplatform/access.js";
import { load, type Config } from "../appplatform/config.js";
import { declaredApp, declaredJobs, verifyJobs, type DeclaredApp } from "../appplatform/declared.js";
import { migrate as platformMigrate, openPool as platformOpenPool, type MigratePool } from "../appplatform/db.js";
import { Enqueuer, newRedis as platformNewRedis, type RedisClient } from "../appplatform/enqueue.js";
import { JobsHandler } from "../appplatform/jobs.js";
import { NOTIFS_SECRETS_DIR, NotifsClient, notifsAppId } from "../appplatform/notifs.js";
import { assertZone } from "../appplatform/zone.js";
import { Jobs } from "./jobs.js";
import { consoleLog, errorClass, type Log } from "./log.js";
import { createApp, type Deps, type Verifier } from "./main.js";
import { adapterError } from "./replies.js";
import { defaultTimer, type Listen, type Timer } from "./shutdown.js";
import { Store, type StorePool } from "./store.js";

export const LISTEN_PORT = 8080;
export const REDIS_CONNECT_BOUND_MS = 2000;

export type PoolLike = StorePool & MigratePool & { end(): Promise<void> };

export interface RedisLike extends RedisClient {
  connect(): Promise<unknown>;
  quit(): Promise<unknown>;
  disconnect(): void;
}

export type Closer = () => Promise<void>;

export interface RunDeps {
  env: Record<string, string | undefined>;
  appYamlPath: string;
  migrationsDir: string;
  staticDir: string;
  draining: () => boolean;
  openPool: (cfg: Config) => PoolLike;
  migrate: (pool: PoolLike, dir: string) => Promise<number>;
  newRedis: (cfg: Config, opts: { clock: () => number; log: Log }) => RedisLike;
  listen: Listen;
  timer: Timer;
  clock: () => number;
  log: Log;
}

/** A startup step failed. `step` names it; the message never carries a secret value (config names keys, never values). */
export class StartupError extends Error {
  readonly step: string;

  constructor(step: string, detail: string) {
    super(`startup: ${step}: ${detail}`);
    this.name = "StartupError";
    this.step = step;
  }
}

const MESSAGE_STEPS: ReadonlySet<string> = new Set(["zone", "config", "jobs", "jobs handler", "migrations"]);

class RedisConnectTimeout extends Error {
  constructor() {
    super("redis connect timed out");
    this.name = "RedisConnectTimeout";
  }
}

/** The app root: the nearest ancestor of this file holding a package.json (`/app` in the image, whether this runs from
 *  `dist/app/` or from the source tree). */
function appRoot(): string {
  let dir = import.meta.dirname;
  for (;;) {
    if (existsSync(path.join(dir, "package.json"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return import.meta.dirname;
    dir = parent;
  }
}

export type AssembleDeps = Omit<RunDeps, "listen">;

/** The real dependencies, with any field replaced by `overrides`. */
export function createRealRunDeps(overrides: Partial<AssembleDeps> = {}): AssembleDeps {
  const root = appRoot();
  return {
    env: process.env,
    appYamlPath: path.join(root, "app.yaml"),
    migrationsDir: path.join(root, "app", "migrations"),
    staticDir: path.join(root, "app", "static"),
    draining: () => false,
    openPool: (cfg) => platformOpenPool(cfg),
    migrate: (pool, dir) => platformMigrate(pool, dir),
    newRedis: (cfg, opts) => platformNewRedis(cfg, opts),
    timer: defaultTimer,
    clock: Date.now,
    log: consoleLog,
    ...Object.fromEntries(Object.entries(overrides).filter(([, v]) => v !== undefined)),
  };
}

export interface Assembled {
  app: Hono<{ Variables: { email: string } }>;
  deps: Deps;
  closers: Closer[];
}

export async function closeRedis(redis: RedisLike): Promise<void> {
  try {
    await redis.quit();
  } catch {
    redis.disconnect(); // the fallback succeeding is not a failure
  }
}

/** `redis.connect()` bounded by the injected timer. An unreachable Redis is logged by class and startup continues: the
 *  client keeps reconnecting, `enqueue` rejects at once meanwhile, and `/healthz` never depends on Redis. */
async function connectBounded(redis: RedisLike, timer: Timer, log: Log): Promise<void> {
  const connecting = redis.connect();
  connecting.catch(() => undefined); // a rejection after the bound fired is not an unhandled rejection
  let cancel: () => void = () => undefined;
  const bound = new Promise<never>((_, reject) => {
    cancel = timer(() => {
      reject(new RedisConnectTimeout());
    }, REDIS_CONNECT_BOUND_MS);
  });
  try {
    await Promise.race([connecting, bound]);
  } catch (err) {
    log(`startup step=queue redis connect failed class=${errorClass(err)}`);
  } finally {
    cancel();
  }
}

function notifsClient(app: DeclaredApp, log: Log): NotifsClient | null {
  if (!app.notifs) return null;
  let appId: string;
  try {
    appId = notifsAppId(app.notifsId);
  } catch {
    log("notifs disabled step=notifs_app_id reason=\"app.yaml has no valid notifs_id\"");
    return null;
  }
  return new NotifsClient(NOTIFS_SECRETS_DIR, appId, { appName: app.name, log });
}

/**
 * Run the startup steps and return the app. On a failure everything opened so far is closed and a StartupError is
 * thrown. `makeVerifier` replaces the Access verifier (the dev server's fixed identity); production never passes it.
 */
export async function assemble(d: AssembleDeps, makeVerifier?: (cfg: Config) => Verifier): Promise<Assembled> {
  const started = d.clock();
  const closers: Closer[] = [];

  async function step<T>(name: string, fn: () => T | Promise<T>): Promise<T> {
    const t0 = d.clock();
    try {
      const result = await fn();
      d.log(`startup step=${name} ok duration_ms=${d.clock() - t0}`);
      return result;
    } catch (err) {
      d.log(`startup step=${name} failed class=${errorClass(err)} duration_ms=${d.clock() - t0}`);
      // Only steps whose messages name keys, jobs or migration versions keep the message; driver steps (database,
      // queue, access, notifs) carry the class only, since a driver message can quote a host, a user or an address.
      const detail = err instanceof Error && MESSAGE_STEPS.has(name) ? `${errorClass(err)}: ${err.message}` : errorClass(err);
      throw new StartupError(name, detail);
    }
  }

  try {
    await step("zone", () => {
      assertZone();
    });
    const cfg = await step("config", () => load(d.env));
    const jobs = new Jobs({ log: d.log });
    const funcs = jobs.funcs();
    const declared = await step("jobs", () => {
      const names = declaredJobs(d.appYamlPath);
      verifyJobs(names, funcs);
      return names;
    });
    const handler = await step("jobs handler", () => new JobsHandler(Buffer.from(cfg.jobsSecret, "utf8"), funcs, { log: d.log }));

    const pool = await step("database", () => d.openPool(cfg));
    closers.push(async () => {
      await pool.end();
    });
    const applied = await step("migrations", () => d.migrate(pool, d.migrationsDir));
    const store = new Store(pool);
    jobs.store = store;

    const verifier = await step("access", () =>
      makeVerifier === undefined ? new AccessVerifier(cfg.accessTeamDomain, cfg.accessAud) : makeVerifier(cfg),
    );

    const redis = await step("queue", () => d.newRedis(cfg, { clock: d.clock, log: d.log }));
    closers.push(() => closeRedis(redis));
    await connectBounded(redis, d.timer, d.log);
    const enqueuer = await step("enqueuer", () => new Enqueuer(redis, cfg.redisKeyPrefix, declared));

    const app = declaredApp(d.appYamlPath);
    const notifs = await step("notifs", () => notifsClient(app, d.log));

    const deps: Deps = {
      verifier,
      jobs: handler,
      store,
      enqueuer,
      notifs,
      declaredApp: app,
      staticDir: d.staticDir,
      clock: d.clock,
      monotonic: (): number => performance.now() / 1000,
      log: d.log,
      draining: d.draining,
    };
    const hono = await step("app", () => createApp(deps));
    d.log(
      `server assembled app=${app.name === "" ? "-" : app.name} notifs=${String(app.notifs)} migrations_applied=${applied} startup_ms=${d.clock() - started}`,
    );
    return { app: hono, deps, closers };
  } catch (err) {
    await closeAll(closers, d.log);
    throw err;
  }
}

async function closeAll(closers: Closer[], log: Log): Promise<void> {
  for (const close of [...closers].reverse()) {
    try {
      await close();
    } catch (err) {
      log(`startup cleanup close failed class=${errorClass(err)}`);
    }
  }
}

/**
 * The production startup. The `listen` field is required and has no default (only the entry owns the DrainState a real
 * server must be built with); every other field defaults to the real one. It calls `listen` exactly once, on port 8080,
 * and returns the server that resolved plus the closers (pool, then Redis) for `installShutdown`.
 */
export async function run(deps: Partial<RunDeps> & { listen: Listen }): Promise<{ server: Server; closers: Closer[] }> {
  const { listen, ...overrides } = deps;
  const d = createRealRunDeps(overrides);
  const { app, closers } = await assemble(d);
  const handler = getRequestListener(app.fetch, {
    overrideGlobalObjects: false,
    // The adapter's own failures (a bad Host header, an invalid URL) get the JSON reply with the security headers.
    errorHandler: adapterError,
  });
  let server: Server;
  try {
    server = await listen(handler, LISTEN_PORT);
  } catch (err) {
    d.log(`startup step=listen failed class=${errorClass(err)}`);
    await closeAll(closers, d.log);
    throw new StartupError("listen", errorClass(err));
  }
  d.log("server ready");
  return { server, closers };
}
