import { describe, expect, it } from "vitest";

import { JobRequest } from "../../appplatform/jobs.js";
import { ADD_NOTE_BY, ADD_NOTE_TEXT, Jobs } from "../jobs.js";
import { Store, type StoreClient, type StorePool } from "../store.js";

/** An in-memory stand-in for Postgres that implements the two statements the job uses and real BEGIN/COMMIT/ROLLBACK. */
class FakeDb {
  keys = new Set<string>();
  items: string[][] = [];
  statements: string[] = [];
  failInsertItem = false;

  pool(): StorePool {
    return {
      query: () => Promise.resolve({ rows: [], rowCount: 0 }),
      connect: () => {
        let pendingKeys = new Set<string>();
        let pendingItems: string[][] = [];
        const client: StoreClient = {
          query: (sql, values = []) => {
            this.statements.push(sql.split(" ")[0] ?? "");
            if (sql === "BEGIN") {
              pendingKeys = new Set(this.keys);
              pendingItems = [...this.items];
              return Promise.resolve({ rows: [], rowCount: null });
            }
            if (sql === "COMMIT") {
              this.keys = pendingKeys;
              this.items = pendingItems;
              return Promise.resolve({ rows: [], rowCount: null });
            }
            if (sql === "ROLLBACK") return Promise.resolve({ rows: [], rowCount: null });
            if (sql.startsWith("INSERT INTO job_runs")) {
              const key = String(values[0]);
              if (pendingKeys.has(key)) return Promise.resolve({ rows: [], rowCount: 0 });
              pendingKeys.add(key);
              return Promise.resolve({ rows: [], rowCount: 1 });
            }
            if (sql.startsWith("INSERT INTO items")) {
              if (this.failInsertItem) return Promise.reject(new Error("insert failed"));
              pendingItems.push(values.map(String));
              return Promise.resolve({
                rows: [{ id: "1", text: values[0], created_by: values[1], source: values[2], created_at: new Date(0) }],
                rowCount: 1,
              });
            }
            return Promise.reject(new Error("unexpected statement"));
          },
          release: () => undefined,
        };
        return Promise.resolve(client);
      },
    };
  }
}

function request(over: { queueId?: string | null; runId?: string } = {}): JobRequest {
  return new JobRequest({
    v: 1,
    runId: over.runId ?? "run-1",
    job: "add-note",
    trigger: "queue",
    attempt: 1,
    queueId: over.queueId ?? null,
  });
}

function jobsOn(db: FakeDb, logs: string[] = []): Jobs {
  const jobs = new Jobs({ log: (l) => logs.push(l) });
  jobs.store = new Store(db.pool());
  return jobs;
}

describe("add-note job", () => {
  it("registers exactly the declared name", () => {
    expect([...new Jobs().funcs().keys()]).toEqual(["add-note"]);
  });

  it("adds one note and the key row in one transaction", async () => {
    const db = new FakeDb();
    await jobsOn(db).addNote(request({ queueId: "q1" }));
    expect(db.items).toEqual([[ADD_NOTE_TEXT, ADD_NOTE_BY, "task"]]);
    expect([...db.keys]).toEqual(["q1"]);
    expect(db.statements).toEqual(["BEGIN", "INSERT", "INSERT", "COMMIT"]);
  });

  it("is a no-op on a redelivery of the same key", async () => {
    const db = new FakeDb();
    const logs: string[] = [];
    const jobs = jobsOn(db, logs);
    await jobs.addNote(request({ queueId: "q1" }));
    await jobs.addNote(request({ queueId: "q1", runId: "run-2" }));
    expect(db.items.length).toBe(1);
    expect(logs.some((l) => l.includes("outcome=duplicate"))).toBe(true);
  });

  it("falls back to the run id for a scheduled run", async () => {
    const db = new FakeDb();
    await jobsOn(db).addNote(request({ runId: "sched-1" }));
    expect([...db.keys]).toEqual(["sched-1"]);
  });

  it("rejects and commits nothing when the note insert fails, so the redelivery retries", async () => {
    const db = new FakeDb();
    db.failInsertItem = true;
    const logs: string[] = [];
    const jobs = jobsOn(db, logs);
    await expect(jobs.addNote(request({ queueId: "q1" }))).rejects.toThrow("insert failed");
    expect(db.keys.size).toBe(0);
    expect(db.items.length).toBe(0);
    expect(db.statements.at(-1)).toBe("ROLLBACK");
    expect(logs.some((l) => l.includes("outcome=error class=Error"))).toBe(true);
    expect(logs.join("\n")).not.toContain("insert failed");
    db.failInsertItem = false;
    await jobs.addNote(request({ queueId: "q1" }));
    expect(db.items.length).toBe(1);
  });

  it("rejects before the database is ready", async () => {
    await expect(new Jobs().addNote(request())).rejects.toThrow("not ready");
  });
});
