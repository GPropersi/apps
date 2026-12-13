"""The harness for the demo API tests: the real app over the in-memory pool, a fake enqueuer, a settable clock, and a
driver that feeds the ASGI app raw `http.request` messages (chunked uploads and header values a client library would
rewrite)."""

import asyncio

from fastapi import FastAPI
from fastapi.testclient import TestClient

from appplatform.access import AccessRejected, Reason
from appplatform.declared import DeclaredApp
from appplatform.jobs import JobsHandler
from app.api import register_api
from app.main import Deps, create_app
from fakes import EMAIL, FakeDb, FakeEnqueuer, FakeNotifs, FakePool

HOST = "testserver"
TOKEN_PREFIX = "email:"


class EmailVerifier:
    """The token `email:<value>` is accepted and answers `<value>` verbatim (so tests choose the identity)."""

    def verify(self, token: str) -> str:
        if token.startswith(TOKEN_PREFIX):
            return token[len(TOKEN_PREFIX):]
        raise AccessRejected(Reason.INVALID)


def as_viewer(email: str = EMAIL) -> dict[str, str]:
    return {"Cf-Access-Jwt-Assertion": TOKEN_PREFIX + email}


class ApiHarness:
    """`notifs` turns the app.yaml flag on; `notifier=False` then leaves the client unconfigured (None), the state of an
    app whose secrets have not been delivered. `name` and `stem` are app.yaml's `name` and `notifs_id`."""

    def __init__(self, *, notifs: bool = False, notifier: bool = True, name: str = "example", stem: str = ""):
        self.db = FakeDb()
        self.pool = FakePool(self.db)
        self.enqueuer = FakeEnqueuer()
        self.notifier = FakeNotifs() if notifs and notifier else None
        self.now = [1000.0]
        deps = Deps(
            verifier=EmailVerifier(),
            jobs=JobsHandler(b"s3cret", {"add-note": lambda _r: None}),
            pool=self.pool,
            enqueuer=self.enqueuer,
            notifs=self.notifier,
            declared_app=DeclaredApp(name=name, notifs=notifs, notifs_id=stem),
            static_dir=None,
            clock=lambda: self.now[0],
        )
        self.app = create_app(deps)
        self.client = TestClient(self.app, raise_server_exceptions=False)

    def do(self, method, path, auth=True, as_email=EMAIL, **kw):
        headers = {**(as_viewer(as_email) if auth else {}), **kw.pop("headers", {})}
        return self.client.request(method, path, headers=headers, **kw)

    def post_json(self, path, body, headers=None, as_email=EMAIL):
        merged = {"Content-Type": "application/json", **(headers or {})}
        return self.do("POST", path, content=body, headers=merged, as_email=as_email)

    def bare_client(self) -> TestClient:
        """The demo routes alone, with no `/api` gate: no identity is ever put in the request state, so the handlers'
        own fail-closed checks are the only thing between the request and the store."""
        bare = FastAPI()
        register_api(bare, self.app.state.deps, self.app.state.store)
        return TestClient(bare, raise_server_exceptions=False)

    def drive(self, method, path, headers, parts, query=b""):
        """Send `parts` as separate http.request messages; returns (status, body). No Content-Length unless `headers`
        carries one. `self.received` counts the receive() calls the app made (a counting read must stop early)."""
        messages = iter(
            [{"type": "http.request", "body": p, "more_body": i < len(parts) - 1} for i, p in enumerate(parts)]
            or [{"type": "http.request", "body": b"", "more_body": False}]
        )
        sent: list[dict] = []

        self.received = 0

        async def receive():
            self.received += 1
            return next(messages, {"type": "http.disconnect"})

        async def send(message):
            sent.append(message)

        raw = [(b"host", HOST.encode())] + [(k.lower().encode(), v.encode()) for k, v in headers.items()]
        scope = {
            "type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1", "method": method, "scheme": "http",
            "path": path, "raw_path": path.encode(), "query_string": query, "root_path": "", "headers": raw,
            "client": ("127.0.0.1", 1), "server": (HOST, 80),
        }
        asyncio.run(self.app(scope, receive, send))
        body = b"".join(m.get("body", b"") for m in sent if m["type"] == "http.response.body")
        return sent[0]["status"], body
