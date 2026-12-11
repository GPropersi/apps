"""Ports go-htmx tasks_test.go: POST /tasks queues the add-note job; htmx, no-JS and failure replies."""

import pytest
from psycopg_pool import PoolTimeout

from appplatform.enqueue import QueueFull, UndeclaredJob
from app.views import TASK_FAILED_TEXT, TASK_QUEUE_FULL_TEXT, TASK_QUEUED_TEXT
from app.status import ZERO_WIDTH_SPACE
from fakes import EMAIL
from harness import Harness, form_headers

HX = {"HX-Request": "true"}


def post_task(hn: Harness, *, hx: bool, body: bytes = b""):
    return hn.open("POST", "/tasks", headers=form_headers(**(HX if hx else {})), body=body)


def hx_headers(rec) -> list[str]:
    return [name for name in rec.headers.keys() if name.upper().startswith("HX-")]


def test_htmx_queues_the_job_and_returns_the_refresh_button_with_the_status():
    hn = Harness()
    rec = post_task(hn, hx=True)
    body = rec.get_data(as_text=True)
    assert rec.status_code == 200 and rec.headers["X-App-Fragment"] == "1" and hx_headers(rec) == []
    assert hn.deps.enqueuer.calls == [("add-note", {"by": EMAIL})]
    assert 'hx-get="/notes?status=task"' in body and "Refresh notes</button>" in body
    assert '<p id="task-status" hx-swap-oob="innerHTML">' in body and TASK_QUEUED_TEXT in body


def test_without_htmx_it_is_303_to_the_queued_page():
    hn = Harness()
    rec = post_task(hn, hx=False)
    assert rec.status_code == 303 and rec.headers["Location"] == "/?queued=1" and rec.get_data() == b""
    assert hn.deps.enqueuer.calls == [("add-note", {"by": EMAIL})]
    assert "X-App-Fragment" not in rec.headers


def test_the_queued_status_alternates_with_the_other_statuses():
    hn = Harness()
    first = post_task(hn, hx=True).get_data(as_text=True)
    second = post_task(hn, hx=True).get_data(as_text=True)
    assert first.endswith(TASK_QUEUED_TEXT + "</p>") and second.endswith(TASK_QUEUED_TEXT + ZERO_WIDTH_SPACE + "</p>")


def test_the_body_is_parsed_by_the_guard_and_ignored():
    hn = Harness()
    assert post_task(hn, hx=True, body=b"anything=1&text=ignored").status_code == 200
    assert hn.deps.enqueuer.calls == [("add-note", {"by": EMAIL})] and hn.db.items == []


@pytest.mark.parametrize(
    ("error", "status", "text"),
    [(QueueFull("full"), 429, TASK_QUEUE_FULL_TEXT), (RuntimeError("secret-detail"), 500, TASK_FAILED_TEXT),
     (PoolTimeout("no connection"), 500, TASK_FAILED_TEXT), (UndeclaredJob("x"), 500, TASK_FAILED_TEXT)],
    ids=["queue full", "other failure", "pool timeout", "undeclared job"],
)
def test_a_failure_is_retargeted_at_the_task_alert_for_htmx(error, status, text, caplog):
    hn = Harness()
    hn.deps.enqueuer.error = error
    rec = post_task(hn, hx=True)
    body = rec.get_data(as_text=True)
    assert rec.status_code == status and rec.headers["X-App-Fragment"] == "1"
    assert rec.headers["HX-Retarget"] == "#task-alert" and rec.headers["HX-Reswap"] == "innerHTML"
    assert body == f'<div class="alert"><p>{text}</p></div>'
    assert "secret-detail" not in body + caplog.text


@pytest.mark.parametrize(("error", "status", "text"), [(QueueFull("full"), 429, TASK_QUEUE_FULL_TEXT), (RuntimeError("x"), 500, TASK_FAILED_TEXT)])
def test_a_failure_without_htmx_is_the_full_page_with_the_same_status(error, status, text):
    hn = Harness()
    hn.deps.enqueuer.error = error
    rec = post_task(hn, hx=False)
    body = rec.get_data(as_text=True)
    assert rec.status_code == status and "<!DOCTYPE html>" in body
    assert f'<div id="task-alert" role="alert"><div class="alert"><p>{text}</p></div></div>' in body
    assert hx_headers(rec) == [] and "X-App-Fragment" not in rec.headers


def test_queue_full_is_logged_as_a_warning_without_the_error_text(caplog):
    hn = Harness()
    hn.deps.enqueuer.error = QueueFull("secret-detail")
    post_task(hn, hx=True)
    assert "enqueue refused: queue full job=add-note" in caplog.text and "secret-detail" not in caplog.text


def test_other_failures_are_logged_by_class_only(caplog):
    hn = Harness()
    hn.deps.enqueuer.error = RuntimeError("secret-detail")
    post_task(hn, hx=True)
    assert "enqueue failed job=add-note class=RuntimeError" in caplog.text and "secret-detail" not in caplog.text


def test_a_pool_timeout_on_the_record_member_call_does_not_stop_the_task():
    hn = Harness()
    hn.db.checkout_error = PoolTimeout("no connection")
    rec = post_task(hn, hx=True)
    assert rec.status_code == 200 and hn.deps.enqueuer.calls == [("add-note", {"by": EMAIL})]


def test_the_no_js_failure_page_survives_a_pool_timeout_while_listing():
    hn = Harness()
    hn.deps.enqueuer.error = QueueFull("full")
    hn.db.checkout_error = PoolTimeout("no connection")
    rec = post_task(hn, hx=False)
    body = rec.get_data(as_text=True)
    assert rec.status_code == 429 and TASK_QUEUE_FULL_TEXT in body and "Couldn't load your notes." in body


def test_the_viewer_is_trimmed_and_lower_cased_like_the_members_table():
    class Mixed:
        def verify(self, token: str) -> str:
            return "  Viewer@Example.COM  "

    hn = Harness(verifier=Mixed())
    assert post_task(hn, hx=True).status_code == 200
    assert hn.deps.enqueuer.calls == [("add-note", {"by": "viewer@example.com"})]


def test_a_whitespace_only_identity_is_no_identity():
    class Blank:
        def verify(self, token: str) -> str:
            return " \t "

    hn = Harness(verifier=Blank())
    rec = post_task(hn, hx=True)
    assert rec.status_code == 401 and hn.deps.enqueuer.calls == []
