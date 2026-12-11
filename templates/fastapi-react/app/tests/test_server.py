"""Ports the go-react server_test.go names that apply at this stage (platform routes, the /api gate, headers, log).

The demo routes (items, tasks, members) and the SPA arrive in later steps; a probe route stands in where a route is
needed to see a 405 or a handler failure behind the gate."""

import asyncio
import json
import logging
import time

import pytest
from fastapi.testclient import TestClient
from psycopg_pool import PoolTimeout
from pydantic import BaseModel

import app.main as main
from appplatform.declared import DeclaredApp
from appplatform.jobs import JobRequest, JobsHandler
from app.main import Deps, create_app
from fakes import EMAIL, GOOD_TOKEN, FakeDb, FakePool, FakeVerifier

AUTH = {"Cf-Access-Jwt-Assertion": GOOD_TOKEN}
SECURITY = {
    "content-security-policy": "default-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'",
    "x-content-type-options": "nosniff",
    "referrer-policy": "same-origin",
}
ONE_MIB = 1 << 20


class Harness:
    def __init__(self, jobs=None, verifier="fake"):
        self.db = FakeDb()
        self.pool = FakePool(self.db)
        self.calls: list[JobRequest] = []
        self.jobs = jobs or JobsHandler(b"s3cret", {"add-note": self.calls.append})
        deps = Deps(
            verifier=FakeVerifier() if verifier == "fake" else verifier,
            jobs=self.jobs,
            pool=self.pool,
            enqueuer=None,
            notifs=None,
            declared_app=DeclaredApp(name="example", notifs=False, notifs_id=""),
            static_dir=None,
            clock=lambda: 0.0,
        )
        self.app = create_app(deps)

        def probe() -> dict:
            return {"ok": True}

        self.app.add_api_route("/api/probe", probe, methods=["GET"])

        def boom() -> dict:
            raise RuntimeError("handler failure")

        self.app.add_api_route("/api/boom", boom, methods=["GET"])

        class Body(BaseModel):
            text: str

        def create(body: Body) -> dict:
            return {"text": body.text}

        self.app.add_api_route("/api/items", create, methods=["POST"])
        self.app.add_api_route("/api/other", create, methods=["POST"])
        self.client = TestClient(self.app, raise_server_exceptions=False)

    def do(self, method, path, auth=True, **kw):
        headers = {**(AUTH if auth else {}), **kw.pop("headers", {})}
        return self.client.request(method, path, headers=headers, **kw)


@pytest.fixture
def hn():
    return Harness()


def assert_security_headers(resp):
    for name, want in SECURITY.items():
        assert resp.headers.get(name) == want, (resp.status_code, name)


def error_code(resp) -> str:
    assert resp.headers["content-type"] == "application/json"
    return resp.json()["error"]


def test_healthz_needs_no_auth_and_no_database(hn):
    hn.db.checkout_error = RuntimeError("database down")
    resp = hn.do("GET", "/healthz", auth=False)
    assert (resp.status_code, resp.text) == (200, "ok\n")
    assert hn.do("HEAD", "/healthz", auth=False).status_code == 200
    assert hn.db.checkouts == 0


@pytest.mark.parametrize(
    ("method", "path"),
    [
        ("GET", "/api/me"), ("GET", "/api/items"), ("POST", "/api/items"), ("POST", "/api/tasks"),
        ("GET", "/api/members?q=ab"), ("GET", "/api/unknown"), ("DELETE", "/api/items"), ("GET", "/api"),
        ("GET", "/api/"), ("GET", "/api/items/"),
    ],
)
def test_every_api_route_is_401_without_identity(hn, method, path):
    resp = hn.do(method, path, auth=False, json={"text": "x"})
    assert resp.status_code == 401
    assert error_code(resp) == "unauthenticated"
    assert resp.headers["cache-control"] == "no-store"
    assert hn.db.members == set() and hn.db.checkouts == 0  # a 401 has no effect, not even a member row


def test_a_bad_token_is_401(hn):
    resp = hn.do("GET", "/api/probe", auth=False, headers={"Cf-Access-Jwt-Assertion": "nope"})
    assert resp.status_code == 401


def test_real_access_gate_fails_closed_without_a_verifier(monkeypatch):
    # Even with a dev identity in the environment, a missing verifier must 401, never pass.
    monkeypatch.setenv("ACCESS_DEV_EMAIL", EMAIL)
    hn = Harness(verifier=None)
    for method, path in [("GET", "/api/me"), ("GET", "/api/items"), ("POST", "/api/items"), ("POST", "/api/tasks")]:
        assert hn.do(method, path, json={"text": "x"}).status_code == 401
    assert hn.db.members == set()


@pytest.mark.parametrize("path", ["/api/nope", "/api/items/1", "/api/", "/api", "/api/probe/"])
def test_api_unknown_path_is_json_404_and_records_the_viewer(hn, path):
    resp = hn.do("GET", path)
    assert resp.status_code == 404
    assert error_code(resp) == "not_found"
    assert resp.headers["cache-control"] == "no-store"
    assert hn.db.members == {EMAIL}


@pytest.mark.parametrize(("method", "path"), [("DELETE", "/api/probe"), ("POST", "/api/probe"), ("PATCH", "/api/probe")])
def test_api_wrong_method_is_json_405_and_records_the_viewer(hn, method, path):
    resp = hn.do(method, path, json={})
    assert resp.status_code == 405
    assert error_code(resp) == "method_not_allowed"
    assert hn.db.members == {EMAIL}


def test_an_authenticated_api_request_records_the_viewer_once(hn):
    assert hn.do("GET", "/api/probe").status_code == 200
    assert hn.do("GET", "/api/probe").status_code == 200
    assert hn.db.members == {EMAIL}


def test_record_member_failure_is_swallowed_and_logged_by_class(hn, caplog):
    hn.db.checkout_error = PoolTimeout("couldn't get a connection after 5.00 sec")
    with caplog.at_level(logging.INFO, logger="app.main"):
        resp = hn.do("GET", "/api/probe")
    assert resp.status_code == 200
    assert "record member failed class=PoolTimeout" in caplog.text
    assert EMAIL not in caplog.text


def test_record_member_is_bounded(hn, monkeypatch, caplog):
    monkeypatch.setattr(main, "RECORD_MEMBER_TIMEOUT_S", 0.05)
    hn.db.member_delay_s = 0.8
    started = time.monotonic()
    with caplog.at_level(logging.INFO, logger="app.main"):
        resp = hn.do("GET", "/api/probe")
    elapsed = time.monotonic() - started
    assert resp.status_code == 200
    assert "record member failed class=TimeoutError" in caplog.text
    assert elapsed < 0.5  # the request did not wait for the stuck store call (the 0.8s one)
    time.sleep(0.9)  # let the abandoned worker finish so it cannot touch the fake after the test


def test_validation_errors_are_400_never_422(hn):
    on_items = hn.do("POST", "/api/items", json={"nope": 1})
    elsewhere = hn.do("POST", "/api/other", json={"nope": 1})
    assert (on_items.status_code, error_code(on_items)) == (400, "invalid_text")
    assert (elsewhere.status_code, error_code(elsewhere)) == (400, "bad_request")


def test_jobs_route_reaches_the_handler_without_access_or_the_guard(hn):
    resp = hn.do("POST", "/_jobs/add-note", auth=False, content=b"{}")
    assert (resp.status_code, resp.text) == (401, "unauthorized\n")  # the handler's text, not the Access JSON
    assert resp.headers["content-type"] == "text/plain; charset=utf-8"
    assert "cache-control" not in resp.headers
    assert hn.db.checkouts == 0


def test_a_delivered_job_runs(hn):
    body = json.dumps({"v": 1, "run_id": "R1", "job": "add-note", "trigger": "queue", "attempt": 1})
    resp = hn.do("POST", "/_jobs/add-note", auth=False, content=body, headers={"Authorization": "Bearer s3cret"})
    assert (resp.status_code, resp.text) == (200, "ok\n")
    assert [c.run_id for c in hn.calls] == ["R1"]


def test_jobs_path_is_passed_decoded_and_without_the_query(hn):
    # %2F decodes to a slash: the handler's path check (404 "not found") runs before the declared-job check, so this
    # text proves the handler saw the decoded path, and no query string.
    resp = hn.do("POST", "/_jobs/add-note%2Fx?x=1", auth=False, headers={"Authorization": "Bearer s3cret"}, content=b"{}")
    assert (resp.status_code, resp.text) == (404, "not found\n")


@pytest.mark.parametrize("method", ["OPTIONS", "HEAD", "GET", "PUT"])
def test_jobs_non_post_methods_reach_the_handler(hn, method):
    resp = hn.do(method, "/_jobs/add-note", auth=False)
    assert resp.status_code == 405
    assert resp.headers["allow"] == "POST"


def test_no_redirect_for_a_trailing_slash(hn):
    jobs = hn.do("POST", "/_jobs/add-note/", auth=False, headers={"Authorization": "Bearer s3cret"}, follow_redirects=False)
    assert (jobs.status_code, "location" in jobs.headers) == (404, False)
    for path in ("/api/items/", "/api/probe/", "/healthz/"):
        resp = hn.do("GET", path, follow_redirects=False)
        assert resp.status_code == 404 and "location" not in resp.headers


class SpyJobs(JobsHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.reads: list[int] = []

    def handle(self, method, path, authorization, read_body):
        def counting(n):
            self.reads.append(n)
            return read_body(n)

        return super().handle(method, path, authorization, counting)


JOB_HEAD = '{"v":1,"run_id":"r","job":"add-note","trigger":"queue","attempt":1,"payload":"'
JOB_TAIL = '"}'


def padded_job_body(total: int) -> bytes:
    body = JOB_HEAD + "a" * (total - len(JOB_HEAD) - len(JOB_TAIL)) + JOB_TAIL
    assert len(body) == total
    return body.encode()


def test_a_wrong_bearer_never_reads_the_body():
    spy = SpyJobs(b"s3cret", {"add-note": lambda _r: None})
    hn = Harness(jobs=spy)
    resp = hn.do("POST", "/_jobs/add-note", auth=False, content=padded_job_body(5000), headers={"Authorization": "Bearer wrong"})
    assert resp.status_code == 401
    assert spy.reads == []
    ok = hn.do("POST", "/_jobs/add-note", auth=False, content=padded_job_body(5000), headers={"Authorization": "Bearer s3cret"})
    assert ok.status_code == 200
    assert spy.reads == [ONE_MIB + 1]  # called once, after the bearer check


def drive_chunked(hn: Harness, total: int, chunk: int = 65536) -> tuple[int, bytes]:
    """POST a body of `total` bytes straight at the ASGI app as many http.request messages (no Content-Length), the way a
    chunked upload reaches it; the TestClient would collapse it into one message."""
    body = padded_job_body(total)
    parts = [body[i : i + chunk] for i in range(0, len(body), chunk)]
    messages = iter(
        [{"type": "http.request", "body": p, "more_body": i < len(parts) - 1} for i, p in enumerate(parts)]
    )
    sent: list[dict] = []

    async def receive():
        return next(messages, {"type": "http.disconnect"})

    async def send(message):
        sent.append(message)

    scope = {
        "type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1", "method": "POST", "scheme": "http",
        "path": "/_jobs/add-note", "raw_path": b"/_jobs/add-note", "query_string": b"", "root_path": "",
        "headers": [(b"host", b"testserver"), (b"authorization", b"Bearer s3cret"), (b"transfer-encoding", b"chunked")],
        "client": ("127.0.0.1", 1), "server": ("testserver", 80),
    }
    asyncio.run(hn.app(scope, receive, send))
    return sent[0]["status"], b"".join(m.get("body", b"") for m in sent if m["type"] == "http.response.body")


def test_an_exactly_1_mib_chunked_body_is_read_in_full():
    seen: list[int] = []
    hn = Harness(jobs=JobsHandler(b"s3cret", {"add-note": lambda r: seen.append(len(r.payload))}))
    status, text = drive_chunked(hn, ONE_MIB)
    assert (status, text) == (200, b"ok\n")
    assert seen == [ONE_MIB - len(JOB_HEAD) - len(JOB_TAIL)]  # the whole payload arrived, so every byte was read


def test_a_chunked_body_over_1_mib_is_400_never_413():
    hn = Harness()
    status, text = drive_chunked(hn, ONE_MIB + 1)
    assert (status, text) == (400, b"bad request body\n")
    assert hn.calls == []


def test_a_body_one_byte_over_1_mib_is_400_never_413(hn):
    resp = hn.do("POST", "/_jobs/add-note", auth=False, content=padded_job_body(ONE_MIB + 1),
                 headers={"Authorization": "Bearer s3cret"})
    assert (resp.status_code, resp.text) == (400, "bad request body\n")
    assert hn.calls == []


class PanickingJobs:
    def handle(self, *_args):
        raise RuntimeError("boom")


def test_a_panic_answers_500_with_the_security_headers(caplog):
    hn = Harness(jobs=PanickingJobs())
    with caplog.at_level(logging.INFO, logger="app.main"):
        resp = hn.do("POST", "/_jobs/add-note", auth=False)
    assert resp.status_code == 500
    assert error_code(resp) == "internal"
    assert_security_headers(resp)
    assert "request panicked" in caplog.text and "RuntimeError" in caplog.text


def test_never_answers_502_503_504(hn):
    hn.db.checkout_error = RuntimeError("database down")
    for method, path in [("GET", "/api/probe"), ("POST", "/api/other"), ("GET", "/nope"), ("GET", "/api/nope")]:
        assert hn.do(method, path).status_code not in (502, 503, 504)
    raised = hn.do("GET", "/api/boom")  # a dependency that raises inside a handler
    assert raised.status_code == 500 and error_code(raised) == "internal"
    assert_security_headers(raised)
    assert Harness(jobs=PanickingJobs()).do("POST", "/_jobs/add-note", auth=False).status_code == 500


def test_security_headers_on_every_response_kind(hn):
    cases = {
        "200 healthz": ("GET", "/healthz", False),
        "200 api": ("GET", "/api/probe", True),
        "400": ("POST", "/api/items", True),
        "401": ("GET", "/api/me", False),
        "404 api": ("GET", "/api/nope", True),
        "404 other": ("GET", "/favicon.ico", False),
        "405 api": ("DELETE", "/api/probe", True),
        "405 other": ("POST", "/healthz", False),
        "jobs route": ("POST", "/_jobs/add-note", False),
        "cdn-cgi route": ("GET", "/cdn-cgi/access/logout", False),
    }
    for name, (method, path, auth) in cases.items():
        resp = hn.do(method, path, auth=auth, json={"nope": 1})
        assert_security_headers(resp)
        assert resp.status_code < 500, name


def test_outside_api_is_text_404_and_405_with_no_redirect(hn):
    missing = hn.do("GET", "/some/route", auth=False)
    wrong = hn.do("POST", "/healthz", auth=False)
    assert (missing.status_code, missing.text) == (404, "not found\n")
    assert (wrong.status_code, wrong.text) == (405, "method not allowed\n")
    assert hn.db.checkouts == 0  # outside /api nothing is recorded


def test_no_route_answers_3xx_or_422(hn):
    for method, path in [("GET", "/api/probe/"), ("POST", "/api/items"), ("GET", "/_jobs/"), ("GET", "//api//probe"), ("GET", "/healthz/")]:
        resp = hn.do(method, path, follow_redirects=False, json={"nope": 1})
        assert not 300 <= resp.status_code < 400 and resp.status_code != 422, (method, path)


def test_the_request_log_has_no_query_email_or_header_values(hn, caplog):
    with caplog.at_level(logging.INFO, logger="app.main"):
        hn.do("GET", "/api/probe?secret=hunter2", headers={"X-Marker": "header-value-xyz"})
        hn.do("GET", "/healthz", auth=False)
    lines = [r.getMessage() for r in caplog.records if r.getMessage().startswith("request ")]
    assert len(lines) == 2
    assert "method=GET path='/api/probe' status=200 duration_ms=" in lines[0]
    for needle in ("hunter2", "secret", EMAIL, GOOD_TOKEN, "header-value-xyz"):
        assert needle not in caplog.text


def test_shutdown_runs_the_closers_last_first():
    order: list[str] = []
    hn = Harness()
    app = create_app(hn.app.state.deps, closers=[lambda: order.append("pool"), lambda: order.append("queue")])
    with TestClient(app):
        assert order == []
    assert order == ["queue", "pool"]


def test_the_module_does_not_define_asgi_until_it_is_read():
    assert "asgi" not in vars(main)
    with pytest.raises(AttributeError):
        main.__getattr__("nope")
