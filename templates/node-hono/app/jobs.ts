// The handlers for the jobs declared in app.yaml (port of fastapi-react `jobs.py`, go-react `jobs.go`).
import { clip, type JobFunc, type JobRequest } from "../appplatform/jobs.js";
import { consoleLog, errorClass, type Log } from "./log.js";
import type { Store } from "./store.js";

export const ADD_NOTE_TEXT = "Added by a background task";
export const ADD_NOTE_BY = "Background task";

export class Jobs {
  /** Set by startup after the migrations ran, before the app listens. */
  store: Pick<Store, "transaction"> | null = null;
  readonly #log: Log;

  constructor(opts: { log?: Log } = {}) {
    this.#log = opts.log ?? consoleLog;
  }

  /** Each job name to its handler; `verifyJobs` checks the keys against app.yaml `jobs[]`. */
  funcs(): Map<string, JobFunc> {
    return new Map<string, JobFunc>([["add-note", (req) => this.addNote(req)]]);
  }

  /**
   * Idempotent on the delivery key (the queue id, else the run id). The key row and the note are written in one
   * transaction, so a redelivery finds the key and does nothing. It resolves only after the commit and rejects (nothing
   * committed) on a store failure.
   */
  async addNote(req: JobRequest): Promise<void> {
    const store = this.store;
    if (store === null) throw new Error("jobs: database is not ready");
    let outcome = "duplicate";
    try {
      await store.transaction(async (tx) => {
        if ((await tx.insertJobRun(req.idempotencyKey, req.job)) !== 0) {
          await tx.createItem(ADD_NOTE_TEXT, ADD_NOTE_BY, "task");
          outcome = "added";
        }
      });
    } catch (err) {
      this.#log(`job finished job=${JSON.stringify(req.job)} run_id=${JSON.stringify(clip(req.runId))} outcome=error class=${errorClass(err)}`);
      throw err;
    }
    this.#log(`job finished job=${JSON.stringify(req.job)} run_id=${JSON.stringify(clip(req.runId))} outcome=${outcome}`);
  }
}
