"""Ports go-react jobs_test.go. The basename differs from appplatform/tests/test_jobs.py on purpose: one pytest run
collects both directories."""

import json
import logging

import pytest
from psycopg_pool import PoolTimeout

from appplatform.declared import declared_jobs, verify_jobs
from appplatform.jobs import JobRequest, JobsHandler
from app.jobs import Jobs
from app.store import Store
from fakes import FakeDb, FakePool
from harness import Harness


def make_jobs(db: FakeDb | None = None) -> tuple[Jobs, FakeDb]:
    db = db or FakeDb()
    jobs = Jobs()
    jobs.store = Store(FakePool(db))
    return jobs, db


def req(run_id: str = "r", queue_id: str | None = None, attempt: int = 1) -> JobRequest:
    return JobRequest(v=1, run_id=run_id, job="add-note", trigger="queue", attempt=attempt, queue_id=queue_id)


def test_same_queue_id_twice_makes_one_item():
    jobs, db = make_jobs()
    jobs.add_note(req("run-1", "01Q", 1))
    jobs.add_note(req("run-2", "01Q", 2))
    assert len(db.items) == 1
    assert db.commits == 2  # one commit per delivery, the redelivery's own transaction writing nothing
    _id, text, created_by, source, _at = db.items[0]
    assert (text, created_by, source) == ("Added by a background task", "Background task", "task")


def test_different_keys_make_two_items():
    jobs, db = make_jobs()
    jobs.add_note(req(queue_id="01A"))
    jobs.add_note(req(queue_id="01B"))
    assert len(db.items) == 2


def test_without_queue_id_dedupes_on_run_id():
    jobs, db = make_jobs()
    jobs.add_note(req("scheduled-run"))
    jobs.add_note(req("scheduled-run"))
    assert len(db.items) == 1
    assert db.job_runs == {"scheduled-run": "add-note"}


def test_failure_rolls_back_the_key_and_a_retry_succeeds():
    jobs, db = make_jobs()
    db.fail_items = RuntimeError("boom")
    with pytest.raises(RuntimeError):
        jobs.add_note(req(queue_id="01F"))  # the runner would never retry if this returned
    assert db.job_runs == {} and db.items == [] and db.commits == 0  # nothing committed
    db.fail_items = None
    jobs.add_note(req(queue_id="01F"))
    assert len(db.items) == 1 and db.commits == 1


def test_pool_timeout_is_a_failure_that_commits_nothing():
    jobs, db = make_jobs()
    db.checkout_error = PoolTimeout("couldn't get a connection after 5.00 sec")
    with pytest.raises(PoolTimeout):
        jobs.add_note(req(queue_id="01P"))
    assert db.items == [] and db.job_runs == {}


def test_before_the_database_is_ready_fails():
    with pytest.raises(RuntimeError):
        Jobs().add_note(req())


def test_failure_log_has_the_class_and_never_the_message(caplog):
    jobs, db = make_jobs()
    db.fail_items = RuntimeError("secret-detail")
    with caplog.at_level(logging.INFO, logger="app.jobs"), pytest.raises(RuntimeError):
        jobs.add_note(req(queue_id="01L"))
    assert "outcome=error" in caplog.text and "RuntimeError" in caplog.text
    assert "secret-detail" not in caplog.text


def test_the_job_note_shows_up_on_the_notes_page_and_in_the_fragment():
    # The queued task's note is what the Refresh notes link and button then show (Step 16 renders both).
    jobs = Jobs()
    hn = Harness()
    jobs.store = hn.store
    jobs.add_note(req("run-1", "01Q"))
    assert "Added by a background task" in hn.get("/").get_data(as_text=True)
    rec = hn.get("/notes", headers={"HX-Request": "true"})
    assert rec.status_code == 200 and "Added by a background task" in rec.get_data(as_text=True)
    assert "Background task" in rec.get_data(as_text=True)  # the by-line is the job's fixed name


def test_through_the_jobs_handler():
    jobs, db = make_jobs()
    handler = JobsHandler(b"s3cret", jobs.funcs())
    body = json.dumps(
        {"v": 1, "run_id": "R1", "job": "add-note", "trigger": "queue", "attempt": 1, "queue_id": "01Z", "payload": {"by": "x"}}
    ).encode()

    def post(auth: str | None) -> int:
        return handler.handle("POST", "/_jobs/add-note", auth, lambda n: body[:n]).status

    assert post(None) == 401
    assert [post("Bearer s3cret"), post("Bearer s3cret")] == [200, 200]
    assert len(db.items) == 1


def test_declared_jobs_match_the_handlers(tmp_path):
    app_yaml = tmp_path / "app.yaml"
    app_yaml.write_text("name: example\njobs:\n  - name: add-note\n    timeout: 30s\n", encoding="utf-8")
    verify_jobs(declared_jobs(str(app_yaml)), Jobs().funcs())
