"""Ports go-htmx server_test.go (routes, gate, headers, 404/405, panic) plus the Flask-specific contract: the exempt
allowlist, the method table, and the `/_jobs` slash and method handling."""

import pytest
from psycopg_pool import PoolTimeout  # the package's own class, as the pool raises it

from appplatform.access import AccessVerifier
from app import main as main_module
from app.main import EXEMPT, JOBS_ENDPOINTS, JOBS_METHODS, METHOD_TABLE
from fakes import EMAIL
from harness import HOST, JOBS_SECRET, Harness, body_of, form_headers, job_body

# Every non-health, non-jobs route plus the unknown-path and wrong-method cases: each must answer 401 without identity.
# Later steps append their routes.
ROUTE_TABLE = [
    ("GET", "/"), ("GET", "/static/app.css"), ("GET", "/static/missing.js"), ("GET", "/static/"), ("GET", "/nope"),
    ("POST", "/"), ("DELETE", "/"), ("POST", "/static/app.css"), ("POST", "/healthz"), ("DELETE", "/healthz"),
    ("OPTIONS", "/"), ("OPTIONS", "/healthz"), ("HEAD", "/notes"), ("GET", "/notes"), ("POST", "/notes"), ("POST", "/tasks"), ("GET", "/tasks"), ("GET", "/members?q=aa"), ("POST", "/members"),
    ("PROPFIND", "/_jobs/x"), ("GET", "/cdn-cgi/access/logout"), ("GET", "/static//app.css"), ("GET", "/_jobs"),
]

# One request per kind of response the server writes; every one carries the security headers.
RESPONSE_KINDS = {
    "200 healthz": ("GET", "/healthz", {"auth": False}),
    "200 head healthz": ("HEAD", "/healthz", {"auth": False}),
    "200 page": ("GET", "/", {}),
    "200 static": ("GET", "/static/app.css", {}),
    "304 static": ("GET", "/static/app.css", {"headers": {"If-None-Match": "*"}}),
    "401": ("GET", "/", {"auth": False}),
    "404 route": ("GET", "/nope", {}),
    "404 static": ("GET", "/static/missing.js", {}),
    "405": ("DELETE", "/", {}),
    "405 options": ("OPTIONS", "/", {}),
    "jobs route": ("POST", "/_jobs/add-note", {"auth": False}),
    "cdn-cgi route 401": ("GET", "/cdn-cgi/access/logout", {"auth": False}),
    "200 notes": ("GET", "/notes", {}),
    "303 notes": ("POST", "/notes", {"headers": form_headers(), "body": b"text=hi"}),
    "303 tasks": ("POST", "/tasks", {"headers": form_headers(), "body": b""}),
    "200 members": ("GET", "/members?q=aa", {}),
    "403 guard": ("POST", "/notes", {"headers": form_headers(Origin="https://evil.example"), "body": b"text=hi"}),
    "413 guard": ("POST", "/notes", {"headers": form_headers(), "body": body_of(5000)}),
    "415 guard": ("POST", "/notes", {"headers": form_headers(**{"Content-Type": "application/json"}), "body": b"{}"}),
    "400 guard": ("POST", "/notes", {"headers": form_headers(), "body": b"text=%zz"}),
}


def do(hn: Harness, kind: tuple) -> object:
    method, path, kw = kind
    return hn.open(method, path, **kw)


def test_healthz_needs_no_auth_and_no_database():
    hn = Harness()
    hn.db.fail_members = RuntimeError("boom")
    for method in ("GET", "HEAD"):
        rec = hn.open(method, "/healthz", auth=False)
        assert rec.status_code == 200
        assert method == "HEAD" or rec.get_data(as_text=True) == "ok\n"
        assert rec.headers["Content-Type"] == "text/plain; charset=utf-8"
    assert hn.db.checkouts == 0


@pytest.mark.parametrize("verifier", ["fake", None, AccessVerifier("team.cloudflareaccess.com", "a" * 64)])
def test_every_route_is_401_without_identity(verifier):
    # `None` and the real verifier (with a garbage token, no network) are the "real gate fails closed" cases.
    hn = Harness(verifier=verifier)
    for method, path in ROUTE_TABLE:
        headers = {"Cf-Access-Jwt-Assertion": "not-a-jwt"} if verifier != "fake" else {}
        rec = hn.open(method, path, auth=False, headers=headers, body=b"x=1" if method == "POST" else None)
        assert rec.status_code == 401, (method, path)
        assert rec.get_data() == (b"" if method == "HEAD" else b'{"error":"unauthenticated"}')  # HEAD has no body
        access_only = method in ("GET", "HEAD") and path in ("/static/app.css", "/static/missing.js")
        assert (rec.headers.get("Cache-Control") == "no-store") != access_only, (method, path)
    assert not hn.touched_database() and hn.deps.enqueuer.calls == []


def test_a_good_token_is_the_only_way_in():
    hn = Harness(verifier=None)
    assert hn.get("/").status_code == 401  # even a well-formed request: no verifier, no access
    hn = Harness()
    assert hn.get("/", headers={"Cf-Access-Jwt-Assertion": "wrong"}, auth=False).status_code == 401
    assert hn.get("/").status_code == 200


def test_jobs_route_is_not_behind_access_and_needs_the_bearer():
    hn = Harness()
    rec = hn.jobs_post("/_jobs/add-note", job_body(), bearer=False)
    assert rec.status_code == 401 and rec.get_data(as_text=True) == "unauthorized\n"  # the handler's, not Access's JSON
    assert rec.headers["Content-Type"] == "text/plain; charset=utf-8"
    assert hn.jobs_post("/_jobs/nope", job_body()).get_data(as_text=True) == "job not declared\n"
    rec = hn.jobs_post("/_jobs/add-note", job_body())
    assert rec.status_code == 200 and rec.get_data(as_text=True) == "ok\n"
    assert len(hn.job_calls) == 1
    assert not hn.touched_database()  # exempt: no record-member, no guard
    assert "Cache-Control" not in rec.headers  # outside no-store too


def test_the_jobs_route_is_not_refused_by_the_form_guard():
    hn = Harness()
    rec = hn.jobs_post("/_jobs/add-note", job_body(), headers={"Content-Type": "application/json", "Origin": "https://evil.example"})
    assert rec.status_code == 200 and len(hn.job_calls) == 1


def test_record_member_runs_on_pages_not_on_static():
    hn = Harness()
    assert hn.get("/static/app.css").status_code == 200
    assert hn.db.checkouts == 0
    assert hn.get("/").status_code == 200
    assert hn.db.members == {EMAIL}


def test_record_member_failures_are_swallowed_and_logged_by_class(caplog):
    hn = Harness()
    hn.db.fail_members = RuntimeError("secret-detail")
    assert hn.get("/").status_code == 200
    assert "record member failed class=RuntimeError" in caplog.text and "secret-detail" not in caplog.text
    assert EMAIL not in caplog.text


def test_record_member_is_bounded_and_a_pool_timeout_is_swallowed(caplog):
    hn = Harness(record_member_timeout_s=0.2)
    hn.db.member_delay_s = 1.0
    assert hn.get("/").status_code == 200
    assert "record member failed class=TimeoutError" in caplog.text
    hn = Harness()
    hn.db.checkout_error = PoolTimeout("no connection")
    assert hn.get("/").status_code == 200
    assert "class=PoolTimeout" in caplog.text


@pytest.mark.parametrize("name", sorted(RESPONSE_KINDS))
def test_security_headers_on_every_response(name):
    rec = do(Harness(), RESPONSE_KINDS[name])
    want = {
        "Content-Security-Policy": "default-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'self'",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "same-origin",
    }
    for header, value in want.items():
        assert rec.headers.get(header) == value, (name, rec.status_code, header)


def test_placeholder_page_is_no_store():
    rec = Harness().get("/")
    assert rec.status_code == 200 and rec.headers["Cache-Control"] == "no-store"
    assert rec.headers["Content-Type"].startswith("text/html")


@pytest.mark.parametrize("name", ["403 guard", "413 guard", "415 guard", "400 guard", "404 route", "405", "405 options"])
def test_refusals_404_and_405_are_no_store(name):
    assert do(Harness(), RESPONSE_KINDS[name]).headers["Cache-Control"] == "no-store"


def test_unknown_path_and_wrong_method():
    hn = Harness()
    rec = hn.get("/nope")
    assert rec.status_code == 404 and rec.get_data(as_text=True) == "not found\n"
    assert rec.headers["Content-Type"].startswith("text/plain")
    assert hn.get("/../../etc/passwd").status_code == 404
    for method, path, allow in [("POST", "/", "GET, HEAD"), ("DELETE", "/static/app.css", "GET, HEAD"), ("PUT", "/healthz", "GET, HEAD")]:
        rec = hn.open(method, path)
        assert rec.status_code == 405 and rec.get_data(as_text=True) == "method not allowed\n", (method, path)
        assert rec.headers["Allow"] == allow
        assert "X-App-Fragment" not in rec.headers and "HX-Retarget" not in rec.headers
    assert hn.db.members == set()  # neither a 404 nor a 405 records a member


@pytest.mark.parametrize("name", sorted(RESPONSE_KINDS))
def test_never_answers_502_503_504(name):
    hn = Harness()
    hn.db.fail_members = RuntimeError("boom")
    hn.db.fail_items = RuntimeError("boom")
    hn.deps.enqueuer.error = RuntimeError("boom")
    assert not 502 <= do(hn, RESPONSE_KINDS[name]).status_code <= 504


def test_a_panic_answers_500_with_the_security_headers(caplog):
    class Boom:
        def handle(self, *_args):
            raise RuntimeError("secret-detail")

    hn = Harness(jobs=Boom())
    rec = hn.jobs_post("/_jobs/add-note", job_body())
    assert rec.status_code == 500 and rec.get_data(as_text=True) == "internal error\n"
    assert rec.headers["X-Content-Type-Options"] == "nosniff" and "X-App-Fragment" not in rec.headers
    assert "request panicked" in caplog.text and "class=RuntimeError" in caplog.text and "secret-detail" not in caplog.text


def test_a_failing_view_after_the_gate_is_a_500_not_a_502(caplog):
    hn = Harness()
    hn.app.view_functions["index"] = lambda: 1 / 0
    rec = hn.get("/")
    assert rec.status_code == 500 and rec.headers["Cache-Control"] == "no-store"


# ---- exempt allowlist and method table -------------------------------------------------------------------------------


def test_the_exempt_allowlist_is_keyed_by_endpoint_and_method():
    assert ("healthz", "GET") in EXEMPT and ("healthz", "HEAD") in EXEMPT
    assert ("healthz", "POST") not in EXEMPT and ("index", "GET") not in EXEMPT and ("static", "GET") not in EXEMPT
    assert EXEMPT == {("healthz", "GET"), ("healthz", "HEAD")} | {(ep, m) for ep in JOBS_ENDPOINTS for m in JOBS_METHODS}
    assert JOBS_METHODS == ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]


def test_post_healthz_is_not_exempt():
    hn = Harness()
    assert hn.open("POST", "/healthz", auth=False).status_code == 401
    rec = hn.open("POST", "/healthz", headers=form_headers(), body=b"x=1")
    assert rec.status_code == 405 and rec.headers["Allow"] == "GET, HEAD"
    assert not hn.touched_database()


def test_unknown_post_with_identity_is_404_with_no_guard_and_no_member():
    hn = Harness()
    rec = hn.open("POST", "/nope", body=b"x=1")  # no form headers at all: the guard would 403 or 415 if it ran
    assert rec.status_code == 404 and rec.get_data(as_text=True) == "not found\n"
    assert not hn.touched_database()


def test_head_and_options_follow_the_method_table():
    hn = Harness()
    for path in ("/", "/healthz", "/static/app.css"):
        assert hn.open("HEAD", path).status_code == 200, path
        rec = hn.open("OPTIONS", path)
        assert rec.status_code == 405 and rec.headers["Allow"] == "GET, HEAD", path
    members_before = set(hn.db.members)
    for method, allow in (("HEAD", "GET, POST"), ("OPTIONS", "GET, POST")):  # `/notes` is GET and POST
        hn.db.members.clear()
        rec = hn.open(method, "/notes")
        assert rec.status_code == 405 and rec.headers["Allow"] == allow, method
        assert rec.get_data() == b"" if method == "HEAD" else rec.get_data(as_text=True) == "method not allowed\n"
        assert hn.db.members == set(), method  # a 405 records no member
    assert members_before == {EMAIL} and hn.db.members == set()


def test_head_on_a_get_only_route_is_405_even_though_werkzeug_adds_head():
    hn = Harness()
    hn.app.add_url_rule("/only-get", endpoint="only_get", view_func=lambda: "x", methods=["GET"], provide_automatic_options=False)
    hn.app.extensions["method_table"]["only_get"] = frozenset({"GET"})
    assert hn.open("GET", "/only-get").status_code == 200
    rec = hn.open("HEAD", "/only-get")
    assert rec.status_code == 405 and rec.headers["Allow"] == "GET"
    assert hn.db.members == {EMAIL}  # only the GET recorded


def test_a_route_missing_from_the_table_is_refused_with_405_for_every_method():
    hn = Harness()
    hn.app.add_url_rule("/unlisted", endpoint="unlisted", view_func=lambda: "x", methods=["GET", "POST"], provide_automatic_options=False)
    for method in ("GET", "HEAD", "POST", "OPTIONS"):
        rec = hn.open(method, "/unlisted", headers=form_headers() if method == "POST" else None, body=b"a=1" if method == "POST" else None)
        assert rec.status_code == 405 and rec.headers["Allow"] == "", method
    assert not hn.touched_database()


def test_the_method_table_equals_the_url_map():
    hn = Harness()
    table = hn.app.extensions["method_table"]
    assert table == METHOD_TABLE
    assert table == {
        "healthz": {"GET", "HEAD"}, "index": {"GET", "HEAD"}, "static": {"GET", "HEAD"},
        "notes": {"GET", "POST"}, "tasks": {"POST"}, "members": {"GET"},
    }  # a later step appends its endpoints here
    assert [r.rule for r in hn.app.url_map.iter_rules() if r.rule == "/notes"] == ["/notes"]  # one /notes rule, no probe
    rules = [r for r in hn.app.url_map.iter_rules() if r.endpoint not in JOBS_ENDPOINTS]
    assert {r.endpoint for r in rules} == set(table)
    for rule in rules:
        assert (rule.methods or set()) - {"HEAD", "OPTIONS"} == set(table[rule.endpoint]) - {"HEAD"}, rule.endpoint
        assert "OPTIONS" not in (rule.methods or set()), rule.endpoint  # automatic OPTIONS is off on every app route
    assert {ep for ep, methods in table.items() if "HEAD" in methods} == {"index", "static", "healthz"}
    assert all(methods <= {"GET", "HEAD", "POST"} for methods in table.values())
    jobs_rules = [r for r in hn.app.url_map.iter_rules() if r.endpoint in JOBS_ENDPOINTS]
    assert len(jobs_rules) == 2 and all(set(r.methods or ()) == set(JOBS_METHODS) for r in jobs_rules)


# ---- /_jobs ----------------------------------------------------------------------------------------------------------


@pytest.mark.parametrize("path", ["/_jobs/add-note/", "/_jobs/", "/_jobs//add-note", "/_jobs/a//b"])
def test_jobs_slash_variants_reach_the_handler_and_never_redirect(path):
    hn = Harness()
    rec = hn.jobs_post(path, job_body())
    assert rec.status_code == 404 and rec.get_data(as_text=True) == "not found\n", path
    assert "Location" not in rec.headers
    assert not hn.touched_database()


@pytest.mark.parametrize("method", ["GET", "POST", "HEAD", "PUT", "DELETE", "OPTIONS"])
def test_jobs_without_a_slash_is_an_unmatched_path_behind_access(method):
    # go-htmx's chi `/_jobs/*` does not match `/_jobs`: Access answers 401, then (with identity) the fixed 404.
    hn = Harness()
    bearer = {"Authorization": "Bearer " + JOBS_SECRET.decode()}
    rec = hn.open(method, "/_jobs", auth=False, headers=bearer)  # a valid bearer is not an identity
    assert rec.status_code == 401 and "Location" not in rec.headers
    assert rec.get_data() == (b"" if method == "HEAD" else b'{"error":"unauthenticated"}')
    rec = hn.open(method, "/_jobs")
    assert rec.status_code == 404 and "Location" not in rec.headers
    assert rec.get_data() == (b"" if method == "HEAD" else b"not found\n")
    assert hn.job_calls == [] and not hn.touched_database()  # no member row for an unmatched path
    assert rec.headers["Cache-Control"] == "no-store"


def test_a_doubled_slash_on_another_route_is_404_not_a_redirect():
    hn = Harness()
    for path in ("/static//app.css", "/notes/", "//nope"):
        rec = hn.get(path)
        assert rec.status_code == 404 and "Location" not in rec.headers, path


def test_options_and_head_on_a_job_are_405_allow_post_from_the_handler():
    hn = Harness()
    for method in ("OPTIONS", "HEAD", "GET", "PUT", "PATCH", "DELETE"):
        rec = hn.open(method, "/_jobs/x", auth=False)
        assert rec.status_code == 405 and rec.headers["Allow"] == "POST", method
        assert rec.headers["Content-Type"] == "text/plain; charset=utf-8"


def test_a_non_standard_method_on_a_job_follows_the_unmatched_path():
    hn = Harness()
    assert hn.open("PROPFIND", "/_jobs/x", auth=False).status_code == 401  # Access first
    rec = hn.open("PROPFIND", "/_jobs/x")
    assert rec.status_code == 405 and rec.get_data(as_text=True) == "method not allowed\n"
    assert rec.headers["Cache-Control"] == "no-store"
    assert hn.job_calls == [] and not hn.touched_database()


def test_a_body_one_byte_over_a_mebibyte_is_a_400_never_a_framework_413():
    hn = Harness()
    assert hn.app.config.get("MAX_CONTENT_LENGTH") is None
    big = b"x" * ((1 << 20) + 1)
    rec = hn.jobs_post("/_jobs/add-note", big)
    assert rec.status_code == 400 and rec.get_data(as_text=True) == "bad request body\n"
    rec = hn.jobs_post("/_jobs/add-note", big, chunked=True)
    assert rec.status_code == 400
    assert hn.job_calls == []


def test_the_jobs_body_is_read_only_after_the_bearer_check():
    class Spy:
        def __init__(self, chunks):
            self.reads = 0
            self.chunks = chunks

        def read(self, n=-1):
            self.reads += 1
            return self.chunks.pop(0) if self.chunks else b""

    hn = Harness()
    spy = Spy([job_body()])
    rec = hn.client.open(
        "/_jobs/add-note", method="POST", base_url=f"https://{HOST}", environ_overrides={"wsgi.input": spy},
        headers={"Authorization": "Bearer wrong", "Content-Type": "application/json"},
    )
    assert rec.status_code == 401 and spy.reads == 0
    assert hn.job_calls == []


def test_record_member_threads_are_capped_and_a_busy_pool_skips_the_record(caplog):
    held = [main_module._WORKERS.acquire(blocking=False) for _ in range(8)]
    try:
        hn = Harness()
        assert hn.get("/").status_code == 200  # the page still renders
        assert hn.db.members == set() and "record member failed class=TimeoutError" in caplog.text
    finally:
        for ok in held:
            if ok:
                main_module._WORKERS.release()
    hn = Harness()
    assert hn.get("/").status_code == 200 and hn.db.members == {EMAIL}


def test_the_url_map_flags_are_pinned():
    # merge_slashes off (no 308 on `//`); strict_slashes stays on, so `/notes/` and `/_jobs` match no rule.
    hn = Harness()
    assert hn.app.url_map.merge_slashes is False and hn.app.url_map.strict_slashes is True
    jobs_rules = [r for r in hn.app.url_map.iter_rules() if r.endpoint in JOBS_ENDPOINTS]
    assert len(jobs_rules) == 2 and all(r.strict_slashes is True for r in jobs_rules)


def test_the_display_name_is_on_the_page_title():
    assert b"<title>Family Pantry</title>" in Harness().get("/").data
