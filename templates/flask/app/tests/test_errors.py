"""Ports go-htmx errors_test.go for the notes, task and members routes: every server-side fragment error carries the
fragment headers and its retarget, every refusal is plain text with none, and a PoolTimeout on any store-touching route
gets the route's own store-failure reply, never the bare fixed 500."""

import pytest
from psycopg_pool import PoolTimeout

from appplatform.enqueue import QueueFull
from fakes import EMAIL
from harness import Harness, form_headers

HX = {"HX-Request": "true"}


def hx_headers(rec) -> list[str]:
    return [name for name in rec.headers.keys() if name.upper().startswith("HX-")]


# name: (method, path, body, extra headers, prep(hn), status, retarget)
def prep_none(hn: Harness) -> None:
    return None


def prep_list_fails(hn: Harness) -> None:
    hn.db.fail_list = RuntimeError("boom")


def prep_create_fails(hn: Harness) -> None:
    hn.db.fail_items = RuntimeError("boom")


def prep_queue_full(hn: Harness) -> None:
    hn.deps.enqueuer.error = QueueFull("full")


def prep_queue_fails(hn: Harness) -> None:
    hn.deps.enqueuer.error = RuntimeError("boom")


FRAGMENT_ERRORS = {
    "422 note": ("POST", "/notes", b"text=", prep_none, 422, "#add-alert"),
    "500 note create": ("POST", "/notes", b"text=hi", prep_create_fails, 500, "#add-alert"),
    "500 notes list": ("GET", "/notes", None, prep_list_fails, 500, "#notes-region"),
    "429 task queue full": ("POST", "/tasks", b"", prep_queue_full, 429, "#task-alert"),
    "500 task enqueue": ("POST", "/tasks", b"", prep_queue_fails, 500, "#task-alert"),
}


@pytest.mark.parametrize("name", sorted(FRAGMENT_ERRORS))
def test_every_error_row_carries_the_fragment_headers_and_its_retarget(name):
    method, path, body, prep, status, retarget = FRAGMENT_ERRORS[name]
    hn = Harness()
    prep(hn)
    headers = form_headers(**HX) if method == "POST" else dict(HX)
    rec = hn.open(method, path, headers=headers, body=body)
    assert rec.status_code == status
    assert rec.headers["X-App-Fragment"] == "1" and rec.headers["Content-Type"] == "text/html; charset=utf-8"
    assert rec.headers["HX-Retarget"] == retarget and rec.headers["HX-Reswap"] == "innerHTML"
    assert "HX-Request" in rec.headers["Vary"]


@pytest.mark.parametrize("name", sorted(FRAGMENT_ERRORS))
def test_the_same_rows_without_htmx_never_carry_a_retarget(name):
    method, path, body, prep, status, _retarget = FRAGMENT_ERRORS[name]
    hn = Harness()
    prep(hn)
    rec = hn.open(method, path, headers=form_headers() if method == "POST" else None, body=body)
    assert rec.status_code == status and hx_headers(rec) == []


REFUSALS = {
    "403 guard": (form_headers(Origin="https://evil.example"), b"text=hi", 403),
    "415 guard": (form_headers(**{"Content-Type": "application/json"}), b"{}", 415),
    "413 guard": (form_headers(**HX), b"text=" + b"a" * 5000, 413),
    "400 guard": (form_headers(**HX), b"text=%zz", 400),
}


@pytest.mark.parametrize("path", ["/notes", "/tasks"])
@pytest.mark.parametrize("name", sorted(REFUSALS))
def test_every_refusal_row_is_plain_text_without_fragment_headers(name, path):
    headers, body, status = REFUSALS[name]
    hn = Harness()
    rec = hn.open("POST", path, headers=headers, body=body)
    assert rec.status_code == status and rec.headers["Content-Type"].startswith("text/plain")
    assert "X-App-Fragment" not in rec.headers and hx_headers(rec) == []
    assert hn.db.items == [] and hn.deps.enqueuer.calls == []


@pytest.mark.parametrize(
    ("method", "path", "allow"),
    [("DELETE", "/notes", "GET, POST"), ("PUT", "/notes", "GET, POST"), ("GET", "/tasks", "POST"), ("DELETE", "/tasks", "POST"),
     ("POST", "/members", "GET"), ("HEAD", "/members", "GET"), ("HEAD", "/notes", "GET, POST")],
)
def test_wrong_methods_are_the_fixed_405_with_no_fragment_headers(method, path, allow):
    rec = Harness().open(method, path, headers=form_headers(**HX) if method != "HEAD" else None)
    assert rec.status_code == 405 and rec.headers["Allow"] == allow
    assert "X-App-Fragment" not in rec.headers and hx_headers(rec) == []
    assert rec.headers["Content-Type"].startswith("text/plain")


# ---- a PoolTimeout on each store-touching route ------------------------------------------------------------------------
# Every pool checkout raises (record-member's included): the route answers as Go does for a store failure, never `500
# internal error`, and record-member's own failure is swallowed.


def pool_timeout(hn: Harness) -> None:
    hn.db.checkout_error = PoolTimeout("no connection")


def test_pool_timeout_post_notes_htmx(caplog):
    hn = Harness()
    pool_timeout(hn)
    rec = hn.post_form(b"text=hi", form_headers(**HX))
    assert rec.status_code == 500 and rec.headers["HX-Retarget"] == "#add-alert" and rec.headers["X-App-Fragment"] == "1"
    assert "Something went wrong on our side. Try again in a minute." in rec.get_data(as_text=True)
    assert "create note failed class=PoolTimeout" in caplog.text and "record member failed class=PoolTimeout" in caplog.text


def test_pool_timeout_post_notes_without_htmx():
    hn = Harness()
    pool_timeout(hn)
    rec = hn.post_form(b"text=hi")
    body = rec.get_data(as_text=True)
    assert rec.status_code == 500 and "<!DOCTYPE html>" in body and "Something went wrong on our side." in body
    assert "Couldn't load your notes." in body  # the page's own list failed with it


def test_pool_timeout_post_tasks_still_queues_and_a_failed_listing_does_not_matter():
    hn = Harness()
    pool_timeout(hn)
    assert hn.open("POST", "/tasks", headers=form_headers(**HX), body=b"").status_code == 200
    rec = hn.open("POST", "/tasks", headers=form_headers(), body=b"")
    assert rec.status_code == 303 and rec.headers["Location"] == "/?queued=1"
    assert len(hn.deps.enqueuer.calls) == 2


def test_pool_timeout_while_enqueuing_is_the_task_failure_reply():
    hn = Harness()
    hn.deps.enqueuer.error = PoolTimeout("no connection")
    rec = hn.open("POST", "/tasks", headers=form_headers(**HX), body=b"")
    assert rec.status_code == 500 and rec.headers["HX-Retarget"] == "#task-alert"
    assert "Something went wrong on our side. Try again in a minute." in rec.get_data(as_text=True)


def test_pool_timeout_get_members(caplog):
    hn = Harness()
    hn.db.members.add("aa@example.com")
    pool_timeout(hn)
    rec = hn.get("/members?q=aa")
    assert rec.status_code == 500 and rec.get_data() == b"" and rec.headers["X-App-Fragment"] == "1"
    assert "HX-Retarget" not in rec.headers and "search members failed class=PoolTimeout" in caplog.text


def test_pool_timeout_get_page_renders_with_the_list_error():
    hn = Harness()
    pool_timeout(hn)
    rec = hn.get("/")
    body = rec.get_data(as_text=True)
    assert rec.status_code == 200 and "<!DOCTYPE html>" in body and "Couldn't load your notes." in body
    assert f"<strong>{EMAIL}</strong>" in body


def test_pool_timeout_get_notes_is_the_retargeted_list_error(caplog):
    hn = Harness()
    pool_timeout(hn)
    rec = hn.get("/notes", headers=HX)
    assert rec.status_code == 500 and rec.headers["HX-Retarget"] == "#notes-region"
    assert "Couldn't load your notes." in rec.get_data(as_text=True)
    assert "list notes failed class=PoolTimeout" in caplog.text


def test_record_member_pool_timeout_is_swallowed_on_every_route(caplog):
    for method, path, body, want in [("GET", "/", None, 200), ("GET", "/notes", None, 500), ("GET", "/members?q=aa", None, 500)]:
        hn = Harness()
        hn.db.checkout_error = PoolTimeout("no connection")
        rec = hn.open(method, path, body=body)
        assert rec.status_code == want and rec.get_data(as_text=True) != "internal error\n", path
    assert "record member failed class=PoolTimeout" in caplog.text
