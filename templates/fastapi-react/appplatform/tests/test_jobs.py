"""Tests for appplatform.jobs (port of jobs_test.go, conformance items 01-06)."""

import logging
import re
from pathlib import Path

import pytest

from appplatform import jobs
from appplatform.jobs import MAX_JOB_BODY, JobRequest, JobsHandler, NoJobsSecretError, clip

TEST_SECRET = "s3cret-token"
BEARER = "Bearer " + TEST_SECRET
GOOD_BODY = (
    '{"v":1,"run_id":"RUN1","job":"add-note","trigger":"queue","attempt":1,"scheduled_for":null,'
    '"queue_id":"Q1","enqueued_at":"2026-11-08T00:00:00Z","payload":{"a":1}}'
)


class FakeJobs:
    def __init__(self, fail_with: Exception | None = None):
        self.effects: dict[str, int] = {}
        self.fail_with = fail_with

    def do(self, req: JobRequest) -> None:
        """Dedupes on idempotency_key, as CONTRACT rule 5 asks of an app."""
        if self.fail_with is not None:
            raise self.fail_with
        self.effects.setdefault(req.idempotency_key, 1)


def noop(_req: JobRequest) -> None:
    return None


def new_handler(funcs):
    return JobsHandler(TEST_SECRET.encode(), funcs)


def call(handler, method, path, auth, body=""):
    data = body.encode() if isinstance(body, str) else body

    def read_body(n: int) -> bytes:
        return data[:n]

    return handler.handle(method, path, auth, read_body)


def test_conformance_01_wrong_or_missing_secret_gives_401():
    f = FakeJobs()
    h = new_handler({"add-note": f.do})
    for name, auth in {
        "wrong secret": "Bearer nope",
        "missing header": None,
        "empty header": "",
        "no scheme": TEST_SECRET,
        "prefix of the secret": "Bearer s3cret",
    }.items():
        assert call(h, "POST", "/_jobs/add-note", auth, GOOD_BODY).status == 401, name
    assert f.effects == {}


def test_bearer_is_checked_before_the_body_is_read():
    h = new_handler({"add-note": FakeJobs().do})
    reads: list[int] = []

    def read_body(n: int) -> bytes:
        reads.append(n)
        return b""

    assert h.handle("POST", "/_jobs/add-note", None, read_body).status == 401
    assert reads == []


def test_body_is_read_at_most_once_with_the_cap_plus_one():
    h = new_handler({"add-note": noop})
    reads: list[int] = []

    def read_body(n: int) -> bytes:
        reads.append(n)
        return GOOD_BODY.encode()

    assert h.handle("POST", "/_jobs/add-note", BEARER, read_body).status == 200
    assert reads == [MAX_JOB_BODY + 1]


def test_conformance_02_unknown_job_gives_404():
    h = new_handler({"add-note": FakeJobs().do})
    for path in ["/_jobs/other", "/_jobs/", "/_jobs/add-note/x", "/other", "/_jobs", "/_jobs//add-note"]:
        assert call(h, "POST", path, BEARER, GOOD_BODY).status == 404, path


def test_non_post_gives_405():
    h = new_handler({"add-note": FakeJobs().do})
    for method in ["GET", "PUT", "DELETE", "HEAD", "OPTIONS", "post"]:
        r = call(h, method, "/_jobs/add-note", BEARER)
        assert r.status == 405, method
        assert r.headers["Allow"] == "POST"


def test_conformance_03_body_with_v_other_than_one_is_rejected():
    f = FakeJobs()
    h = new_handler({"add-note": f.do})
    bodies = {
        "v 2": GOOD_BODY.replace('"v":1', '"v":2', 1),
        "v missing": '{"run_id":"RUN1","job":"add-note","attempt":1}',
        "not json": "nope",
        "empty run_id": GOOD_BODY.replace('"RUN1"', '""', 1),
        "job path mismatch": GOOD_BODY.replace('"job":"add-note"', '"job":"x"', 1),
        "attempt 0": GOOD_BODY.replace('"attempt":1', '"attempt":0', 1),
        "oversize": '{"v":1,"run_id":"R","job":"add-note","attempt":1,"payload":"' + "a" * MAX_JOB_BODY + '"}',
    }
    for name, body in bodies.items():
        assert call(h, "POST", "/_jobs/add-note", BEARER, body).status == 400, name
    assert f.effects == {}


def test_conformance_04_duplicate_queue_id_has_a_single_effect():
    f = FakeJobs()
    h = new_handler({"add-note": f.do})
    for i in range(2):
        assert call(h, "POST", "/_jobs/add-note", BEARER, GOOD_BODY).status == 200, i
    assert f.effects == {"Q1": 1}


def test_idempotency_key_falls_back_to_run_id():
    base = {"v": 1, "run_id": "R", "job": "j", "trigger": "queue", "attempt": 1}
    assert JobRequest(**base, queue_id="Q9").idempotency_key == "Q9"
    assert JobRequest(**base).idempotency_key == "R"
    assert JobRequest(**base, queue_id="").idempotency_key == "R"


def test_conformance_05_handler_failure_never_answers_2xx():
    f = FakeJobs(fail_with=RuntimeError("db down after partial work"))
    h = new_handler({"add-note": f.do})
    r = call(h, "POST", "/_jobs/add-note", BEARER, GOOD_BODY)
    assert r.status == 500
    assert b"db down" not in r.body
    assert r.body == b"job failed\n"


def test_nil_job_func_answers_200():
    h = new_handler({"add-note": None})
    assert call(h, "POST", "/_jobs/add-note", BEARER, GOOD_BODY).status == 200


def test_conformance_06_secret_comparison_is_constant_time_digest():
    h = new_handler({"add-note": None})
    for auth in [BEARER + "x", BEARER[:-1], "bearer " + TEST_SECRET, "Bearer  " + TEST_SECRET, "Bearer \ud800"]:
        assert call(h, "POST", "/_jobs/add-note", auth, GOOD_BODY).status == 401, auth
    assert call(h, "POST", "/_jobs/add-note", BEARER, GOOD_BODY).status == 200


def test_conformance_06_source_uses_constant_time_compare():
    src = Path(jobs.__file__).read_text()
    code = "\n".join(line for line in src.splitlines() if not line.lstrip().startswith("#"))
    assert "hmac.compare_digest(" in code
    assert "hashlib.sha256" in code
    assert not re.search(r"(authorization|secret\w*|got)\s*(==|!=)", code)
    assert not re.search(r"(==|!=)\s*(authorization|self\._secret\w*|got)\b", code)


def test_check_order_is_404_then_405_then_401_then_404():
    h = new_handler({"add-note": noop})
    assert call(h, "POST", "/_jobs/other", None, GOOD_BODY).status == 401, "job names must not leak"
    r = call(h, "GET", "/_jobs/add-note", None)
    assert (r.status, r.headers["Allow"]) == (405, "POST")
    assert call(h, "POST", "/_jobs/a/b", None, GOOD_BODY).status == 404
    assert call(h, "POST", "/_jobs/other", BEARER, GOOD_BODY).status == 404


def test_scheduled_run_dedupes_on_run_id():
    f = FakeJobs()
    h = new_handler({"add-note": f.do})
    body = GOOD_BODY.replace('"queue_id":"Q1"', '"queue_id":null', 1)
    for _ in range(2):
        assert call(h, "POST", "/_jobs/add-note", BEARER, body).status == 200
    assert f.effects == {"RUN1": 1}


def _pad(n: int) -> str:
    """A valid body of exactly n bytes."""
    base = '{"v":1,"run_id":"R","job":"add-note","attempt":1,"payload":""}'
    return base.replace('""', '"' + "a" * (n - len(base)) + '"', 1)


def test_body_boundary_and_odd_bodies():
    h = new_handler({"add-note": noop})
    assert call(h, "POST", "/_jobs/add-note", BEARER, _pad(MAX_JOB_BODY)).status == 200
    assert call(h, "POST", "/_jobs/add-note", BEARER, _pad(MAX_JOB_BODY + 1)).status == 400
    odd = {
        "trailing garbage": GOOD_BODY + " x",
        "v as string": GOOD_BODY.replace('"v":1', '"v":"1"', 1),
        "v too big": GOOD_BODY.replace('"v":1', '"v":9223372036854775808', 1),
        "attempt too big": GOOD_BODY.replace('"attempt":1', '"attempt":9223372036854775808', 1),
        "v as bool": GOOD_BODY.replace('"v":1', '"v":true', 1),
        "v as float": GOOD_BODY.replace('"v":1', '"v":1.0', 1),
        "missing job": '{"v":1,"run_id":"R","attempt":1}',
        "attempt string": GOOD_BODY.replace('"attempt":1', '"attempt":"1"', 1),
        "queue id number": GOOD_BODY.replace('"Q1"', "5", 1),
        "not an object": "[1]",
        "null": "null",
        "empty": "",
        "NaN": GOOD_BODY.replace('{"a":1}', "NaN", 1),
        "invalid utf-8": b'{"v":1,"run_id":"\xff"}',
        "deep nesting": '{"v":1,"run_id":"R","job":"add-note","attempt":1,"payload":' + "[" * 100000 + "]" * 100000 + "}",
    }
    for name, body in odd.items():
        assert call(h, "POST", "/_jobs/add-note", BEARER, body).status == 400, name


def test_a_failing_body_read_is_400():
    h = new_handler({"add-note": noop})

    def read_body(_n: int) -> bytes:
        raise OSError("client went away")

    assert h.handle("POST", "/_jobs/add-note", BEARER, read_body).status == 400


def test_every_reply_is_fixed_plain_text_and_never_echoes_input():
    bad = FakeJobs(fail_with=RuntimeError("secret-detail"))
    h = new_handler({"add-note": noop, "fails": bad.do})
    fail_body = GOOD_BODY.replace('"job":"add-note"', '"job":"fails"', 1)
    replies = {
        "401": call(h, "POST", "/_jobs/add-note", None, GOOD_BODY),
        "405": call(h, "GET", "/_jobs/add-note", BEARER),
        "400": call(h, "POST", "/_jobs/add-note", BEARER, GOOD_BODY.replace('"RUN1"', '"RUN1-echo"', 1) + "x"),
        "500": call(h, "POST", "/_jobs/fails", BEARER, fail_body),
        "200": call(h, "POST", "/_jobs/add-note", BEARER, GOOD_BODY),
        "404": call(h, "POST", "/_jobs/<script>", BEARER, GOOD_BODY),
    }
    for name, r in replies.items():
        assert r.headers["X-Content-Type-Options"] == "nosniff", name
        assert r.headers["Content-Type"].startswith("text/plain"), name
        text = r.body.decode()
        assert "echo" not in text and "secret-detail" not in text and "script" not in text, name


def test_responses_are_fixed_plain_text():
    h = new_handler({"add-note": FakeJobs().do})
    r = call(h, "POST", "/_jobs/<script>", BEARER, GOOD_BODY)
    assert r.headers["X-Content-Type-Options"] == "nosniff"
    assert r.headers["Content-Type"].startswith("text/plain")
    assert "script" not in r.body.decode()


def test_declared_and_undeclared_jobs_are_indistinguishable_without_the_secret():
    h = new_handler({"add-note": noop})
    declared = call(h, "POST", "/_jobs/add-note", None, GOOD_BODY)
    undeclared = call(h, "POST", "/_jobs/other", None, GOOD_BODY)
    assert declared.status == 401
    assert (declared.status, declared.headers, declared.body) == (undeclared.status, undeclared.headers, undeclared.body)


def test_no_reply_status_is_a_redirect_or_a_gateway_or_422():
    h = new_handler({"add-note": noop, "fails": FakeJobs(fail_with=RuntimeError("x")).do})
    forbidden = {422, 502, 503, 504}
    failing = GOOD_BODY.replace('"job":"add-note"', '"job":"fails"', 1)
    assert call(h, "POST", "/_jobs/fails", BEARER, failing).status == 500
    for method in ["POST", "GET", "PUT"]:
        for path in ["/_jobs/add-note", "/_jobs/", "/_jobs", "/x", "/_jobs/a/b"]:
            for auth in [None, BEARER]:
                for body in [GOOD_BODY, "", "{"]:
                    status = call(h, method, path, auth, body).status
                    assert not 300 <= status < 400 and status not in forbidden, (method, path, auth, body)


def test_empty_secret_is_a_startup_error():
    with pytest.raises(NoJobsSecretError):
        JobsHandler(b"", {})
    assert JobsHandler(b"x", {}) is not None


def test_declared_funcs_are_copied_at_construction():
    funcs = {"add-note": noop}
    h = new_handler(funcs)
    funcs["other"] = noop
    assert call(h, "POST", "/_jobs/other", BEARER, GOOD_BODY).status == 404


def test_logged_values_are_clipped_and_quoted(caplog):
    h = new_handler({})
    with caplog.at_level(logging.INFO, logger="appplatform.jobs"):
        call(h, "POST", "/_jobs/" + "a" * 500 + "\nforged", BEARER, GOOD_BODY)
    assert caplog.records
    assert "job=%r" in caplog.records[0].msg
    assert len(clip("a" * 500)) == 80
    message = caplog.records[0].getMessage()
    assert "\n" not in message
    assert "a" * 80 in message
    assert "a" * 81 not in message


def test_body_carrying_now_is_accepted_and_ignored():
    f = FakeJobs()
    h = new_handler({"add-note": f.do})
    for now in ('"2026-12-15T15:00:00Z"', '"nope"', "null"):
        body = GOOD_BODY[:-1] + ', "now": ' + now + "}"
        assert call(h, "POST", "/_jobs/add-note", BEARER, body).status == 200, now
    assert f.effects == {"Q1": 1}
