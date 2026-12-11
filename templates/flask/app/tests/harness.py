"""The shared test harness: the real Flask app over the in-memory pool. `/notes` is the real notes route (GET and POST),
which is what exercises the chain, the form guard and the method table on a GET and a POST route.

Imported by the test files in this directory (no `__init__.py`, so the directory is on sys.path)."""

import io
import json
import re
from pathlib import Path
from typing import Any
from urllib.parse import urlencode

from markupsafe import escape

from appplatform.access import AccessRejected, Reason
from appplatform.declared import DeclaredApp
from appplatform.jobs import JobsHandler
from app import run
from app.main import Deps, create_app
from app.store import Store
from fakes import EMAIL, GOOD_TOKEN, FakeDb, FakeEnqueuer, FakeNotifs, FakePool, FakeVerifier

HOST = "app.example.test"
JOBS_SECRET = b"s3cret"
FORM = "application/x-www-form-urlencoded"
STATIC_DIR = run.STATIC_DIR


def form_headers(**extra: str) -> dict[str, str]:
    """A same-origin htmx-style form POST's headers; a value of "" removes that header."""
    headers = {"Content-Type": FORM, "Origin": f"https://{HOST}", "Sec-Fetch-Site": "same-origin"}
    headers.update(extra)
    return {k: v for k, v in headers.items() if v != ""}


def body_of(n: int) -> bytes:
    """A form body of exactly n bytes."""
    return b"text=" + b"a" * (n - len("text="))


def job_body(job: str = "add-note", run_id: str = "R1") -> bytes:
    return json.dumps({"v": 1, "run_id": run_id, "job": job, "trigger": "queue", "attempt": 1, "queue_id": "01Z"}).encode()


class Harness:
    def __init__(self, *, verifier: Any = "fake", static_dir: Path | None = STATIC_DIR, **deps_over: Any):
        self.db = FakeDb()
        self.pool = FakePool(self.db)
        self.job_calls: list[Any] = []
        self.jobs_handler = JobsHandler(JOBS_SECRET, {"add-note": self.job_calls.append})
        deps = dict(
            verifier=FakeVerifier() if verifier == "fake" else verifier,
            jobs=self.jobs_handler, pool=self.pool, enqueuer=FakeEnqueuer(), notifs=FakeNotifs(),
            declared_app=DeclaredApp(name="example", notifs=False, notifs_id="a0b0c0d0e0"), static_dir=static_dir,
            display_name="Family Pantry",
        )
        deps.update(deps_over)
        self.deps = Deps(**deps)
        self.app = create_app(self.deps)
        self.store: Store = self.app.extensions["store"]
        self.client = self.app.test_client()

    def open(self, method: str, path: str, *, auth: bool = True, headers: dict[str, str] | None = None, body: bytes | None = None,
             chunked: bool = False) -> Any:
        sent = dict(headers or {})
        if auth:
            sent.setdefault("Cf-Access-Jwt-Assertion", GOOD_TOKEN)
        kwargs: dict[str, Any] = {"method": method, "headers": sent, "base_url": f"https://{HOST}"}
        if "Content-Length" in sent:  # the builder would overwrite a header; a garbled value must reach the environ
            kwargs["environ_overrides"] = {"CONTENT_LENGTH": sent.pop("Content-Length")}
        if body is not None:
            if chunked:
                sent["Transfer-Encoding"] = "chunked"
                kwargs["input_stream"] = io.BytesIO(body)
            else:
                kwargs["data"] = body
        return self.client.open(path, **kwargs)

    def get(self, path: str, **kw: Any) -> Any:
        return self.open("GET", path, **kw)

    def post_form(self, body: bytes | str, headers: dict[str, str] | None = None, *, path: str = "/notes", chunked: bool = False) -> Any:
        data = body.encode() if isinstance(body, str) else body
        return self.open("POST", path, headers=form_headers() if headers is None else headers, body=data, chunked=chunked)

    def jobs_post(self, path: str, body: bytes = b"", *, bearer: bool = True, headers: dict[str, str] | None = None,
                 chunked: bool = False) -> Any:
        sent = dict(headers or {})
        if bearer:
            sent["Authorization"] = "Bearer " + JOBS_SECRET.decode()
        return self.open("POST", path, auth=False, headers=sent, body=body, chunked=chunked)

    def touched_database(self) -> bool:
        return bool(self.db.checkouts or self.db.items or self.db.members)

    def hx_post(self, path: str, form: dict[str, str] | None = None, *, token: str = GOOD_TOKEN) -> Any:
        """A same-origin htmx form POST (the phone routes' only accepted shape)."""
        headers = form_headers(**{"HX-Request": "true", "Cf-Access-Jwt-Assertion": token})
        return self.post_form(urlencode(form or {}), headers, path=path)

    def hx_get(self, path: str, *, token: str = GOOD_TOKEN) -> Any:
        return self.get(path, headers={"HX-Request": "true", "Cf-Access-Jwt-Assertion": token})


OTHER_EMAIL = "other@example.test"
OTHER_TOKEN = "other-token"


class TwoPeopleVerifier:
    """GOOD_TOKEN is the viewer, OTHER_TOKEN a second person."""

    def verify(self, token: str) -> str:
        if token == GOOD_TOKEN:
            return EMAIL
        if token == OTHER_TOKEN:
            return OTHER_EMAIL
        raise AccessRejected(Reason.INVALID)


def esc(text: str) -> str:
    """The text as Jinja writes it into HTML (an apostrophe becomes an entity)."""
    return str(escape(text))


def text_of(r: Any) -> str:
    return r.get_data(as_text=True)


def set_up(hn: Harness) -> None:
    """The viewer already has a phone (ntfy) setup."""
    hn.db.ntfy_users[EMAIL] = "u-9"


def error_fragment(r: Any, status: int, target: str, text: str) -> str:
    """The shape every server-side phone error shares: status, retarget, innerHTML swap, fragment marker, no-store."""
    body = text_of(r)
    assert r.status_code == status, body
    assert r.headers["HX-Retarget"] == target
    assert r.headers["HX-Reswap"] == "innerHTML"
    assert r.headers["X-App-Fragment"] == "1"
    assert r.headers["Cache-Control"] == "no-store"
    assert esc(text) in body
    return body


def focus_targets(body: str) -> int:
    """How many elements the response asks the page to focus (autofocus, data-focus, a heading marker)."""
    return len(re.findall(r"\bautofocus\b|\bdata-focus\b|data-focus-id=", body))


def notify_harness(**deps_over: Any) -> Harness:
    """A harness whose app declares `notifs: true`, so the phone routes exist."""
    declared = DeclaredApp(name="demo", notifs=True, notifs_id="a0b0c0d0e0")
    return Harness(declared_app=declared, **deps_over)
