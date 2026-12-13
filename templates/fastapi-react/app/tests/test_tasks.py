"""Ports the go-react server_test.go names for POST /api/tasks (the guard cases for tasks are in test_items.py)."""

import logging

import pytest

from api_harness import ApiHarness
from appplatform.enqueue import EnvelopeTooLarge, QueueFull, UndeclaredJob
from fakes import EMAIL

BODIES = {
    "empty": "",
    "object": "{}",
    "malformed": '{"a":',
    "array": "[1,2]",
    "string": '"hi"',
    "non-empty object": '{"by":"someone-else","x":1}',
    "not json at all": "<xml/>",
}


@pytest.fixture
def hn():
    return ApiHarness()


@pytest.mark.parametrize("name", list(BODIES))
def test_tasks_ignore_the_body(hn, name):
    resp = hn.post_json("/api/tasks", BODIES[name])
    assert resp.status_code == 202, name
    assert resp.json() == {"id": "01TESTULID0000000000000000"}
    assert hn.enqueuer.calls == [("add-note", {"by": EMAIL})]  # only the viewer, never anything from the body


def test_tasks_enqueue_with_the_verified_identity(hn):
    assert hn.post_json("/api/tasks", "{}", as_email="other@example.test").status_code == 202
    assert hn.enqueuer.calls == [("add-note", {"by": "other@example.test"})]


@pytest.mark.parametrize(
    ("name", "err", "status", "code"),
    [
        ("queue full", QueueFull("queue is full"), 429, "queue_full"),
        ("redis failure", RuntimeError("raw-redis-error"), 500, "queue_error"),
        ("too large", EnvelopeTooLarge("raw-redis-error too large"), 500, "queue_error"),
        ("undeclared", UndeclaredJob("raw-redis-error undeclared"), 500, "queue_error"),
    ],
)
def test_tasks_queue_errors(hn, caplog, name, err, status, code):
    hn.enqueuer.error = err
    with caplog.at_level(logging.INFO, logger="app.api"):
        resp = hn.post_json("/api/tasks", "{}")
    assert resp.status_code == status, name
    assert resp.headers["content-type"] == "application/json"
    assert resp.json() == {"error": code}
    assert ("enqueue failed job=add-note class=" in caplog.text) == (status == 500)  # a full queue is not logged
    assert "raw-redis-error" not in caplog.text


def test_tasks_only_accept_post(hn):
    for method in ("GET", "PATCH", "PUT", "DELETE"):
        resp = hn.do(method, "/api/tasks", content="{}")
        assert (resp.status_code, resp.json()) == (405, {"error": "method_not_allowed"}), method
    assert hn.enqueuer.calls == []
