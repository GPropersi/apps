"""The SPA catch-all (go-react `spa.go`, `TestSPAServing`, `TestSPAHandlerDefensive500s`, the SPA rows of
`TestSecurityHeadersOnEveryResponse`), run through the real app with a static directory."""

import asyncio

import pytest
from fastapi.testclient import TestClient

import app.spa as spa
from appplatform.declared import DeclaredApp
from appplatform.jobs import JobsHandler
from app.main import Deps, create_app
from fakes import GOOD_TOKEN, FakeDb, FakePool, FakeVerifier

INDEX = "<!doctype html><title>spa</title>"
HASHED = "public, max-age=31536000, immutable"
AUTH = {"Cf-Access-Jwt-Assertion": GOOD_TOKEN}
CSP = "default-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'"


@pytest.fixture
def root(tmp_path):
    static = tmp_path / "static"
    (static / "assets").mkdir(parents=True)
    (static / "index.html").write_text(INDEX)
    (static / "assets" / "app-abc123.js").write_text("console.log(1)")
    (static / "robots.txt").write_text("User-agent: *\n")
    (tmp_path / "secret.txt").write_text("do not serve")
    return static


def build(static_dir):
    deps = Deps(
        verifier=FakeVerifier(),
        jobs=JobsHandler(b"s3cret", {"add-note": lambda _r: None}),
        pool=FakePool(FakeDb()),
        enqueuer=None,
        notifs=None,
        declared_app=DeclaredApp(name="example", notifs=False, notifs_id=""),
        static_dir=static_dir,
        clock=lambda: 0.0,
    )
    return create_app(deps)


@pytest.fixture
def client(root):
    return TestClient(build(root), raise_server_exceptions=False)


CASES = {
    "root": ("GET", "/", 200, INDEX, "no-cache"),
    "index.html": ("GET", "/index.html", 200, INDEX, "no-cache"),
    "client route": ("GET", "/some/route", 200, INDEX, "no-cache"),
    "trailing slash": ("GET", "/some/route/", 200, INDEX, "no-cache"),
    "cdn-cgi falls to spa": ("GET", "/cdn-cgi/access/logout", 200, INDEX, "no-cache"),
    "hashed asset": ("GET", "/assets/app-abc123.js", 200, "console.log(1)", HASHED),
    "root file": ("GET", "/robots.txt", 200, "User-agent: *\n", "no-cache"),
    "missing asset": ("GET", "/assets/x.js", 404, "not found\n", None),
    "missing asset noext": ("GET", "/assets/x", 404, "not found\n", None),
    "assets dir": ("GET", "/assets/", 404, "not found\n", None),
    "assets bare": ("GET", "/assets", 404, "not found\n", None),
    "favicon": ("GET", "/favicon.ico", 404, "not found\n", None),
    "missing with ext": ("GET", "/docs/guide.html", 404, "not found\n", None),
    "head route": ("HEAD", "/some/route", 200, "", "no-cache"),
    "head missing": ("HEAD", "/favicon.ico", 404, "", None),
    "post": ("POST", "/", 405, "method not allowed\n", None),
    "put route": ("PUT", "/some/route", 405, "method not allowed\n", None),
    "post healthz": ("POST", "/healthz", 405, "method not allowed\n", None),
}


@pytest.mark.parametrize("name", list(CASES))
def test_spa_serving(client, name):
    method, path, status, body, cache = CASES[name]
    resp = client.request(method, path)
    assert resp.status_code == status, name
    assert resp.text == body, name
    assert resp.headers.get("cache-control") == cache, name


def test_a_directory_that_exists_is_a_client_route_not_a_listing(root, client):
    (root / "docs").mkdir()
    resp = client.get("/docs")
    assert (resp.status_code, resp.text) == (200, INDEX)


@pytest.mark.parametrize("method,path", [("POST", "/"), ("PUT", "/some/route"), ("DELETE", "/assets/app-abc123.js")])
def test_other_methods_answer_405_allow_get_head(client, method, path):
    resp = client.request(method, path)
    assert resp.status_code == 405
    assert resp.headers["allow"] == "GET, HEAD"
    assert resp.headers["content-type"] == "text/plain; charset=utf-8"


def test_head_has_the_get_content_length_and_no_body(client):
    got = client.get("/assets/app-abc123.js")
    head = client.head("/assets/app-abc123.js")
    assert head.status_code == 200
    assert head.content == b""
    assert head.headers["content-length"] == got.headers["content-length"] == str(len("console.log(1)"))
    assert head.headers["cache-control"] == HASHED


@pytest.mark.parametrize(
    "path,want",
    [
        ("/", "text/html; charset=utf-8"),
        ("/assets/app-abc123.js", "text/javascript; charset=utf-8"),
        ("/assets/app-abc123.css", "text/css; charset=utf-8"),
        ("/favicon.svg", "image/svg+xml"),
        ("/robots.txt", "text/plain; charset=utf-8"),
        ("/blob.unknownext", "application/octet-stream"),
    ],
)
def test_content_types_follow_the_extension(root, client, path, want):
    (root / "assets" / "app-abc123.css").write_text("a{}")
    (root / "favicon.svg").write_text("<svg/>")
    (root / "blob.unknownext").write_text("x")
    assert client.get(path).headers["content-type"] == want


def test_an_unnameable_path_is_a_404_not_a_500(client):
    for path in ["/" + "a" * 300, "/assets/" + "b" * 300 + ".js"]:
        resp = client.get(path)
        assert resp.status_code in (200, 404), path
    assert client.get("/assets/" + "b" * 300 + ".js").status_code == 404


def test_missing_paths_are_text_plain(client):
    for path in ["/assets/y.js", "/favicon.ico"]:
        assert client.get(path).headers["content-type"] == "text/plain; charset=utf-8"


def test_clean_name_collapses_dots_and_slashes():
    assert spa.clean_name("/") == "index.html"
    assert spa.clean_name("") == "index.html"
    assert spa.clean_name("/../../etc/passwd") == "etc/passwd"
    assert spa.clean_name("//a//b/../c") == "a/c"
    assert spa.clean_name("/assets/../index.html") == "index.html"


def drive(app, method, path):
    """One request with the path exactly as given (an HTTP client library would normalise dot segments away)."""
    sent: list[dict] = []

    async def receive():
        return {"type": "http.request", "body": b"", "more_body": False}

    async def send(message):
        sent.append(message)

    scope = {
        "type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1", "method": method, "scheme": "http",
        "path": path, "raw_path": path.encode(), "query_string": b"", "root_path": "", "headers": [(b"host", b"testserver")],
        "client": ("127.0.0.1", 1), "server": ("testserver", 80),
    }
    asyncio.run(app(scope, receive, send))
    body = b"".join(m.get("body", b"") for m in sent if m["type"] == "http.response.body")
    return sent[0]["status"], body


def test_dot_dot_never_leaves_the_build_directory(root):
    app = build(root)
    assert drive(app, "GET", "/../../etc/passwd") == (200, INDEX.encode())
    status, body = drive(app, "GET", "/../secret.txt")
    assert status == 404
    assert b"do not serve" not in body
    status, body = drive(app, "GET", "/assets/../../secret.txt")
    assert status == 404
    assert b"do not serve" not in body


def test_a_nul_in_the_path_is_not_found_not_a_crash(root):
    status, _ = drive(build(root), "GET", "/a\x00b.js")
    assert status == 404


def test_an_unreadable_file_is_a_plain_500_never_a_client_route(root, monkeypatch):
    def refuse(_root, _name):
        raise PermissionError("denied")

    monkeypatch.setattr(spa, "read_file", refuse)
    resp = TestClient(build(root), raise_server_exceptions=False).get("/index.html")
    assert (resp.status_code, resp.text) == (500, "internal error\n")
    assert resp.headers["content-type"] == "text/plain; charset=utf-8"


def test_a_missing_index_is_a_plain_404(tmp_path):
    empty = tmp_path / "empty"
    empty.mkdir()
    resp = TestClient(build(empty), raise_server_exceptions=False).get("/some/route")
    assert (resp.status_code, resp.text) == (404, "not found\n")


def test_without_a_static_dir_nothing_is_served(tmp_path):
    resp = TestClient(build(None), raise_server_exceptions=False).get("/")
    assert (resp.status_code, resp.text) == (404, "not found\n")


def test_registered_routes_win_over_the_spa(client):
    assert client.get("/healthz").text == "ok\n"
    unauthorized = client.post("/_jobs/add-note", content=b"{}")
    assert (unauthorized.status_code, unauthorized.text) == (401, "unauthorized\n")  # the jobs handler, not index.html
    wrong = client.get("/_jobs/add-note")
    assert (wrong.status_code, wrong.headers["allow"]) == (405, "POST")


def test_api_paths_never_fall_to_the_spa(client):
    unauth = client.get("/api/nope")
    assert (unauth.status_code, unauth.json()) == (401, {"error": "unauthenticated"})
    missing = client.get("/api/nope", headers=AUTH)
    assert (missing.status_code, missing.json()) == (404, {"error": "not_found"})
    assert missing.headers["cache-control"] == "no-store"
    bare = client.get("/api", headers=AUTH)
    assert (bare.status_code, bare.json()) == (404, {"error": "not_found"})
    wrong = client.delete("/api/items", headers=AUTH)
    assert (wrong.status_code, wrong.json()) == (405, {"error": "method_not_allowed"})


@pytest.mark.parametrize(
    "method,path",
    [("GET", "/"), ("GET", "/favicon.ico"), ("POST", "/"), ("GET", "/cdn-cgi/access/logout"), ("GET", "/assets/app-abc123.js")],
)
def test_security_headers_on_spa_responses(client, method, path):
    resp = client.request(method, path)
    assert resp.headers["content-security-policy"] == CSP
    assert resp.headers["x-content-type-options"] == "nosniff"
    assert resp.headers["referrer-policy"] == "same-origin"


def test_spa_requests_record_no_member(root):
    db = FakeDb()
    deps = Deps(
        verifier=FakeVerifier(), jobs=JobsHandler(b"s3cret", {}), pool=FakePool(db), enqueuer=None, notifs=None,
        declared_app=DeclaredApp(name="example", notifs=False, notifs_id=""), static_dir=root, clock=lambda: 0.0,
    )
    TestClient(create_app(deps)).get("/some/route")
    assert db.checkouts == 0
