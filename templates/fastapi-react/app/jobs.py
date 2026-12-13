"""The handlers for the jobs declared in app.yaml (port of go-react `jobs.go`)."""

import logging

from appplatform.jobs import JobFunc, JobRequest, clip

from app.store import Store

log = logging.getLogger("app.jobs")

ADD_NOTE_TEXT = "Added by a background task"
ADD_NOTE_BY = "Background task"


class Jobs:
    """`store` is set by startup after the migrations ran, before the app listens."""

    def __init__(self) -> None:
        self.store: Store | None = None

    def funcs(self) -> dict[str, JobFunc]:
        """Each job name to its handler; `appplatform.declared.verify_jobs` checks the keys against app.yaml `jobs[]`."""
        return {"add-note": self.add_note}

    def add_note(self, req: JobRequest) -> None:
        """Idempotent on the delivery key (the queue id, else the run id).

        The key row and the note are written in one transaction, so a redelivery finds the key and does nothing. It
        returns only after the commit and raises (nothing committed) on a store failure.
        """
        store = self.store
        if store is None:
            raise RuntimeError("jobs: database is not ready")
        outcome = "duplicate"
        try:
            with store.transaction() as tx:
                if tx.insert_job_run(req.idempotency_key, req.job) != 0:
                    tx.create_item(ADD_NOTE_TEXT, ADD_NOTE_BY, "task")
                    outcome = "added"
        except Exception as exc:
            log.error("job finished job=%r run_id=%r outcome=error class=%s", req.job, clip(req.run_id), type(exc).__name__)
            raise
        log.info("job finished job=%r run_id=%r outcome=%s", req.job, clip(req.run_id), outcome)
