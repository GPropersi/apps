// The explicit SQL for items, job runs and members (the queries of fastapi-react `store.py`, itself go-react
// `sql/queries.sql`). Unnamed, parameterised statements only (PgBouncer-safe: no prepared statement, no session state).
//
// A single statement runs through `pool.query` (one pooled connection, atomic by itself). `transaction` checks out one
// connection and wraps the block in BEGIN/COMMIT, rolling back when it throws. The pool checkout is bounded (5s by
// `openPool`): a saturated pool rejects, which every caller treats as a store failure.

export const LIST_ITEMS_LIMIT = 50;

const LIST_ITEMS = "SELECT id, text, created_by, source, created_at FROM items ORDER BY id DESC LIMIT 50";
const CREATE_ITEM =
  "INSERT INTO items (text, created_by, source) VALUES ($1, $2, $3) RETURNING id, text, created_by, source, created_at";
const INSERT_JOB_RUN = "INSERT INTO job_runs (idempotency_key, job) VALUES ($1, $2) ON CONFLICT DO NOTHING";
// Exported so the image test runs the shipped SQL text against the real Postgres instead of a retyped copy.
export const RECORD_MEMBER = "INSERT INTO members (email) VALUES ($1) ON CONFLICT (email) DO NOTHING";
// Prefix search as a range (the ~>=~ / ~<~ operators use the text_pattern_ops index under any collation; there is no
// LIKE, so no escaping). COLLATE "C" keeps that index in the plan and gives byte order.
export const SEARCH_MEMBERS =
  "SELECT email FROM members WHERE email ~>=~ $1::text AND email ~<~ $2::text AND email <> $3::text " +
  'ORDER BY email COLLATE "C" LIMIT $4';

// Phone notifications, per person keyed by the lower-cased email. The per-person advisory lock is taken first in every
// read-then-write of a person's notify rows, so two concurrent first calls provision once and the destination cap holds.
const LOCK_NOTIFS_EMAIL = "SELECT pg_advisory_xact_lock(hashtext($1::text))";
const GET_NTFY_USER_ID = "SELECT ntfy_user_id FROM notifs_users WHERE email = $1";
const SET_NTFY_USER_ID = "INSERT INTO notifs_users (email, ntfy_user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING";
const LIST_DESTINATIONS = "SELECT id, notifs_id, kind, label, hint, stale FROM destinations WHERE email = $1 ORDER BY id";
const COUNT_DESTINATIONS = "SELECT count(*)::bigint AS total FROM destinations WHERE email = $1";
const GET_DESTINATION_COUNTS =
  "SELECT count(*)::bigint AS total, (count(*) FILTER (WHERE stale))::bigint AS stale FROM destinations WHERE email = $1";
const INSERT_DESTINATION =
  "INSERT INTO destinations (email, notifs_id, kind, label, hint) VALUES ($1, $2, $3, $4, $5) " +
  "RETURNING id, notifs_id, kind, label, hint, stale";
const GET_OWN_DESTINATION =
  "SELECT id, notifs_id, kind, label, hint, stale FROM destinations WHERE id = $1 AND email = $2";
const SET_OWN_DESTINATION_STALE = "UPDATE destinations SET stale = $1 WHERE id = $2 AND email = $3";
const DELETE_OWN_DESTINATION = "DELETE FROM destinations WHERE id = $1 AND email = $2";

/** One stored phone destination. `notifsId` is the id delivery-api owns; the URL and secrets are never stored. */
export interface Destination {
  /** bigserial: kept exact here and converted to a JSON number at the edge (an unsafe one is a store failure). */
  id: bigint;
  notifsId: number;
  kind: string;
  label: string;
  hint: string;
  stale: boolean;
}

/** What the page shows: whether ntfy is set up and how many destinations exist. */
export interface PhoneState {
  ntfy: boolean;
  destinations: number;
  stale_destinations: number;
}

/** The statements of the notify flows that share one transaction with the per-person advisory lock. */
export interface NotifsTx {
  /** Wait until no other transaction holds this person's notify lock; it is released at commit or rollback. */
  lockNotifsEmail(email: string): Promise<void>;
  getNtfyUserId(email: string): Promise<string | null>;
  setNtfyUserId(email: string, ntfyUserId: string): Promise<void>;
  countDestinations(email: string): Promise<number>;
  insertDestination(email: string, notifsId: number, kind: string, label: string, hint: string): Promise<Destination>;
}

export interface Item {
  /** Postgres bigserial: the pg driver returns it as text, so it is kept exact here and converted at the JSON edge. */
  id: bigint;
  text: string;
  createdBy: string;
  source: string;
  createdAt: Date;
}

interface QueryResult {
  rows: unknown[];
  rowCount: number | null;
}

export interface StoreClient {
  query(sql: string, values?: unknown[]): Promise<QueryResult>;
  release(destroy?: boolean): void;
}

/** The part of `pg.Pool` the store uses, so tests can record statements and fail checkouts. */
export interface StorePool {
  query(sql: string, values?: unknown[]): Promise<QueryResult>;
  connect(): Promise<StoreClient>;
}

/** What the request layers need from the store (grows with the routes). */
export interface AppStore {
  recordMember(email: string): Promise<void>;
  listItems(): Promise<Item[]>;
  createItem(text: string, createdBy: string, source: string): Promise<Item>;
  searchMembers(prefix: string, upper: string, viewer: string, maxRows: number): Promise<string[]>;
  /** One pooled connection and one transaction: commit when `fn` resolves, roll back when it throws. */
  notifsTransaction<T>(fn: (tx: NotifsTx) => Promise<T>): Promise<T>;
  /** Two reads, as in go-react: ntfy set up, then the destination counts. */
  phoneState(email: string): Promise<PhoneState>;
  getNtfyUserId(email: string): Promise<string | null>;
  listDestinations(email: string): Promise<Destination[]>;
  /** The row scoped to its owner: another person's id is null, exactly like a missing one. */
  getOwnDestination(id: bigint, email: string): Promise<Destination | null>;
  /** Rows updated: 0 when the row is gone or not the person's. */
  setOwnDestinationStale(stale: boolean, id: bigint, email: string): Promise<number>;
  /** Rows deleted: 0 when the row is gone or not the person's. */
  deleteOwnDestination(id: bigint, email: string): Promise<number>;
}

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

/** A bigint column (the driver returns text) as a JS number; one past 2^53 is a store failure. */
function safeInt(v: string | number | bigint): number {
  const b = BigInt(v);
  if (b > MAX_SAFE || b < -MAX_SAFE) throw new RangeError("store: integer is not safe");
  return Number(b);
}

function toDestination(row: unknown): Destination {
  const r = row as {
    id: string | number | bigint;
    notifs_id: string | number | bigint;
    kind: string;
    label: string;
    hint: string;
    stale: boolean;
  };
  return { id: BigInt(r.id), notifsId: safeInt(r.notifs_id), kind: r.kind, label: r.label, hint: r.hint, stale: r.stale };
}

function toItem(row: unknown): Item {
  const r = row as { id: string | number | bigint; text: string; created_by: string; source: string; created_at: Date };
  return { id: BigInt(r.id), text: r.text, createdBy: r.created_by, source: r.source, createdAt: r.created_at };
}

/** The statements that may share one transaction (the add-note job needs the key row and the item together). */
export class StoreTx implements NotifsTx {
  readonly #client: StoreClient;

  constructor(client: StoreClient) {
    this.#client = client;
  }

  async lockNotifsEmail(email: string): Promise<void> {
    await this.#client.query(LOCK_NOTIFS_EMAIL, [email]);
  }

  async getNtfyUserId(email: string): Promise<string | null> {
    const res = await this.#client.query(GET_NTFY_USER_ID, [email]);
    const row = res.rows[0] as { ntfy_user_id: string } | undefined;
    return row === undefined ? null : row.ntfy_user_id;
  }

  async setNtfyUserId(email: string, ntfyUserId: string): Promise<void> {
    await this.#client.query(SET_NTFY_USER_ID, [email, ntfyUserId]);
  }

  async countDestinations(email: string): Promise<number> {
    const res = await this.#client.query(COUNT_DESTINATIONS, [email]);
    const row = res.rows[0] as { total: string } | undefined;
    return row === undefined ? 0 : safeInt(row.total);
  }

  async insertDestination(email: string, notifsId: number, kind: string, label: string, hint: string): Promise<Destination> {
    const res = await this.#client.query(INSERT_DESTINATION, [email, notifsId, kind, label, hint]);
    const row = res.rows[0];
    if (row === undefined) throw new Error("store: insert returned no row");
    return toDestination(row);
  }

  /** Rows inserted: 0 when the key already exists (a redelivery). */
  async insertJobRun(idempotencyKey: string, job: string): Promise<number> {
    const res = await this.#client.query(INSERT_JOB_RUN, [idempotencyKey, job]);
    return res.rowCount ?? 0;
  }

  async createItem(text: string, createdBy: string, source: string): Promise<Item> {
    const res = await this.#client.query(CREATE_ITEM, [text, createdBy, source]);
    const row = res.rows[0];
    if (row === undefined) throw new Error("store: insert returned no row");
    return toItem(row);
  }
}

export class Store implements AppStore {
  readonly #pool: StorePool;

  constructor(pool: StorePool) {
    this.#pool = pool;
  }

  /** One pooled connection and one transaction: commit when `fn` resolves, roll back when it throws. */
  async transaction<T>(fn: (tx: StoreTx) => Promise<T>): Promise<T> {
    const client = await this.#pool.connect();
    let broken = false;
    try {
      await client.query("BEGIN");
      const result = await fn(new StoreTx(client));
      await client.query("COMMIT");
      return result;
    } catch (err) {
      try {
        await client.query("ROLLBACK");
      } catch {
        broken = true; // the connection cannot be trusted any more: destroy it instead of returning it to the pool
      }
      throw err;
    } finally {
      client.release(broken);
    }
  }

  async listItems(): Promise<Item[]> {
    const res = await this.#pool.query(LIST_ITEMS);
    return res.rows.map(toItem);
  }

  async createItem(text: string, createdBy: string, source: string): Promise<Item> {
    return this.transaction((tx) => tx.createItem(text, createdBy, source));
  }

  async recordMember(email: string): Promise<void> {
    await this.#pool.query(RECORD_MEMBER, [email]);
  }

  async searchMembers(prefix: string, upper: string, viewer: string, maxRows: number): Promise<string[]> {
    const res = await this.#pool.query(SEARCH_MEMBERS, [prefix, upper, viewer, maxRows]);
    return res.rows.map((r) => (r as { email: string }).email);
  }

  async notifsTransaction<T>(fn: (tx: NotifsTx) => Promise<T>): Promise<T> {
    return this.transaction(fn);
  }

  async phoneState(email: string): Promise<PhoneState> {
    const ntfy = (await this.getNtfyUserId(email)) !== null;
    const res = await this.#pool.query(GET_DESTINATION_COUNTS, [email]);
    const row = res.rows[0] as { total: string; stale: string } | undefined;
    return {
      ntfy,
      destinations: row === undefined ? 0 : safeInt(row.total),
      stale_destinations: row === undefined ? 0 : safeInt(row.stale),
    };
  }

  /** The person's ntfy user id, or null when they have no notifs_users row (not set up). */
  async getNtfyUserId(email: string): Promise<string | null> {
    const res = await this.#pool.query(GET_NTFY_USER_ID, [email]);
    const row = res.rows[0] as { ntfy_user_id: string } | undefined;
    return row === undefined ? null : row.ntfy_user_id;
  }

  async listDestinations(email: string): Promise<Destination[]> {
    const res = await this.#pool.query(LIST_DESTINATIONS, [email]);
    return res.rows.map(toDestination);
  }

  async getOwnDestination(id: bigint, email: string): Promise<Destination | null> {
    const res = await this.#pool.query(GET_OWN_DESTINATION, [id.toString(), email]);
    const row = res.rows[0];
    return row === undefined ? null : toDestination(row);
  }

  async setOwnDestinationStale(stale: boolean, id: bigint, email: string): Promise<number> {
    const res = await this.#pool.query(SET_OWN_DESTINATION_STALE, [stale, id.toString(), email]);
    return res.rowCount ?? 0;
  }

  async deleteOwnDestination(id: bigint, email: string): Promise<number> {
    const res = await this.#pool.query(DELETE_OWN_DESTINATION, [id.toString(), email]);
    return res.rowCount ?? 0;
  }
}
