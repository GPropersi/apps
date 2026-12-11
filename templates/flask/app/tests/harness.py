"""The shared test harness: the real Flask app over the in-memory pool, with a probe `/notes` route standing in for the
page that step 16 adds (it lets the chain, the form guard and the method table be exercised on a GET and a POST route).

Imported by the test files in this directory (no `__init__.py`, so the directory is on sys.path)."""

import io
import json
from pathlib import Path
from typing import Any

from flask import Response, redirect, request

from appplatform.declared import DeclaredApp
from appplatform.jobs import JobsHandler
from app import run
from app.main import Deps, create_app, plain
from app.store import Store
from fakes import GOOD_TOKEN, FakeDb, FakeEnqueuer, FakeNotifs, FakePool, FakeVerifier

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
    def __init__(self, *, verifier: Any = "fake", static_dir: Path | None = STATIC_DIR, probe: bool = True, **deps_over: Any):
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
        if probe:
            self.add_probe()
        self.client = self.app.test_client()

    def add_probe(self) -> None:
        """`/notes`: GET answers `ok`; POST stores the form's first `text` as an item and answers 303."""

        def notes() -> Response:
            if request.method == "POST":
                self.store.create_item(request.form.get("text", ""), "viewer", "web")
                return redirect("/", code=303)
            return plain(200, "ok")

        self.app.add_url_rule("/notes", endpoint="notes_probe", view_func=notes, methods=["GET", "POST"], provide_automatic_options=False)
        self.app.extensions["method_table"]["notes_probe"] = frozenset({"GET", "POST"})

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
