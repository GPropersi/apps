// Small Postgres pool and a plain ordered migration runner (port of db.py / the go-react postgres.go behaviour).
//
// PgBouncer-safe: unnamed statements only, no session state, no advisory locks. The role has `CONNECTION LIMIT 3`, so
// the pool holds at most 2 connections and migrations share it. Migrations are `NNNNN_*.sql` files recorded in
// `schema_migrations`, each in its own transaction, the whole run bounded by a timer.
import { readdirSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import pg from "pg";
import type { Config } from "./config.js";

export const MIGRATE_TIMEOUT_MS = 60000;

const FILE_RE = /^(\d{5})_[A-Za-z0-9_.-]+\.sql$/;

const CREATE_TABLE =
  "CREATE TABLE IF NOT EXISTS schema_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())";

/** A migration failed (rolled back), the directory is invalid, or the run timed out. */
export class MigrationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MigrationError";
  }
}

function errClass(err: unknown): string {
  return err instanceof Error ? err.constructor.name : typeof err;
}

/** Open the pool from the DB_* settings. The pool `error` listener (an unhandled one would crash the process) logs the
 *  error class only; it is attached here so every consumer inherits it. No connection is made until first use. */
export function openPool(cfg: Config): pg.Pool {
  const pool = new pg.Pool({
    host: cfg.dbHost,
    port: cfg.dbPort,
    database: cfg.dbName,
    user: cfg.dbUser,
    password: cfg.dbPassword,
    max: 2,
    connectionTimeoutMillis: 5000,
    idleTimeoutMillis: 30000,
    ssl: false, // the database is on the private platform network
  });
  pool.on("error", (err: unknown) => {
    console.error(`db pool error (${errClass(err)})`);
  });
  return pool;
}

export interface MigrateClient {
  query(sql: string, values?: unknown[]): Promise<{ rows: unknown[] }>;
  release(destroy?: boolean): void;
  on?(event: "error", listener: (err: unknown) => void): unknown;
}

export interface MigratePool {
  connect(): Promise<MigrateClient>;
}

/** Arms a timer and returns its cancel function (`setTimeout` by default; tests inject their own). */
export type MigrateTimer = (fn: () => void, ms: number) => () => void;

export interface MigrateOptions {
  timeoutMs?: number;
  timer?: MigrateTimer;
}

const defaultTimer: MigrateTimer = (fn, ms) => {
  const handle = setTimeout(fn, ms);
  return () => {
    clearTimeout(handle);
  };
};

function migrationFiles(dir: string): Array<[string, string]> {
  let names: string[];
  try {
    // statSync follows symlinks (like Path.is_file), so a linked migration is applied, never silently skipped.
    names = readdirSync(dir)
      .filter((n) => n.endsWith(".sql") && statSync(join(dir, n)).isFile())
      .sort();
  } catch (err) {
    throw new MigrationError(`cannot read the migrations directory: ${errClass(err)}`);
  }
  const files: Array<[string, string]> = [];
  for (const name of names) {
    const m = FILE_RE.exec(name);
    if (m === null) throw new MigrationError(`migration file ${JSON.stringify(name)} is not named NNNNN_name.sql`);
    files.push([m[1] ?? "", name]);
  }
  const versions = files.map(([v]) => v);
  if (new Set(versions).size !== versions.length) throw new MigrationError("two migration files share a version");
  return files;
}

/** Apply the pending migrations in version order, each file in its own transaction. Applied versions are skipped, so a
 *  second run against the same state applies nothing. A failing file rolls back and throws naming its version. The
 *  whole run is bounded by `timeoutMs`: on timeout the connection is destroyed (`release(true)`; the server rolls back
 *  the open transaction on disconnect) and the error names the migration in flight. Returns how many files ran. */
export async function migrate(pool: MigratePool, dir: string, opts: MigrateOptions = {}): Promise<number> {
  const timeoutMs = opts.timeoutMs ?? MIGRATE_TIMEOUT_MS;
  const timer = opts.timer ?? defaultTimer;
  const started = Date.now();
  const files = migrationFiles(dir);
  console.log(`migrations start files=${files.length} timeout_ms=${timeoutMs}`);

  let client: MigrateClient;
  try {
    client = await pool.connect();
  } catch (err) {
    console.error(`migration pool checkout failed (${errClass(err)})`);
    throw new MigrationError(`migration pool checkout failed: ${errClass(err)}`);
  }
  // A drop while no query is active would otherwise be an unhandled 'error' event; the next query surfaces it.
  client.on?.("error", (err: unknown) => {
    console.error(`migration connection error (${errClass(err)})`);
  });
  let released = false;
  const release = (destroy: boolean): void => {
    if (released) return;
    released = true;
    client.release(destroy);
  };

  let inFlight = "bookkeeping";
  let timedOut = false;
  let cancelTimer: () => void = () => undefined;
  const timeout = new Promise<never>((_, reject) => {
    cancelTimer = timer(() => {
      timedOut = true;
      release(true);
      reject(new MigrationError(`migration ${inFlight} cancelled: exceeded ${timeoutMs}ms`));
    }, timeoutMs);
  });

  const query = async (sql: string, values?: unknown[]): Promise<{ rows: unknown[] }> => {
    if (timedOut) throw new MigrationError("migrations timed out");
    return client.query(sql, values);
  };

  let broken = false;
  const work = (async (): Promise<number> => {
    try {
      await query("BEGIN");
      await query(CREATE_TABLE);
      await query("COMMIT");
      await query("BEGIN");
      const rows = (await query("SELECT version FROM schema_migrations")).rows as Array<{ version: string }>;
      await query("COMMIT");
      const done = new Set(rows.map((r) => r.version));
      let applied = 0;
      for (const [version, name] of files) {
        if (done.has(version)) continue;
        inFlight = version;
        const sql = await readFile(join(dir, name), "utf8");
        const step = Date.now();
        try {
          await query("BEGIN");
          await query(sql);
          await query("INSERT INTO schema_migrations (version) VALUES ($1)", [version]);
          await query("COMMIT");
        } catch (err) {
          if (timedOut) throw err;
          try {
            await query("ROLLBACK");
          } catch {
            broken = true; // a connection that cannot roll back is not returned to the pool
          }
          console.error(`migration ${version} failed (${errClass(err)})`);
          const text = err instanceof Error ? err.message : "unknown error";
          throw new MigrationError(`migration ${version} failed: ${errClass(err)}: ${text}`);
        }
        applied += 1;
        console.log(`migration ${version} applied duration_ms=${Date.now() - step}`);
      }
      return applied;
    } catch (err) {
      if (timedOut || err instanceof MigrationError) throw err; // a timeout already reported itself and destroyed the client
      broken = true;
      console.error(`migration bookkeeping failed (${errClass(err)})`);
      const text = err instanceof Error ? err.message : "unknown error";
      throw new MigrationError(`migration bookkeeping failed: ${errClass(err)}: ${text}`);
    }
  })();
  // After a timeout the destroyed connection makes `work` reject later; that must not be an unhandled rejection.
  work.catch(() => undefined);
  timeout.catch(() => undefined);

  try {
    const applied = await Promise.race([work, timeout]);
    console.log(`migrations done applied=${applied} duration_ms=${Date.now() - started}`);
    return applied;
  } catch (err) {
    console.error(`migrations failed duration_ms=${Date.now() - started}`);
    throw err;
  } finally {
    cancelTimer();
    release(broken);
  }
}
