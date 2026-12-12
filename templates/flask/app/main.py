"""The Flask app: platform routes, the Access gate, the form guard, security headers and the request log (go-htmx `server.go`).

Edge note: Cloudflare's Traefik errors middleware replaces 502-504 bodies with the platform down page, so this app
answers its own failures with 4xx or 500 and never with 502, 503 or 504.

One `before_request` chain (`_chain`) drives everything, in go-htmx's order: Access, no-store, the method table, the
form guard (POST), `require_hx` (a notify POST without `HX-Request: true`), record-member, then the view. Only an
explicit allowlist (endpoint and method) skips it. An unknown path or a method outside the table gets Access, no-store
and the fixed 404 or 405, and nothing else (no guard, no member row). The demo pages register from their own modules
(notes, tasks, members, and notify when the declared app has `notifs: true`).
"""

import hashlib
import logging
import mimetypes
import re
import threading
import time
import traceback
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Protocol
from urllib.parse import parse_qsl

from flask import Flask, Response, g, request
from werkzeug.datastructures import MultiDict
from werkzeug.exceptions import HTTPException, MethodNotAllowed
from werkzeug.routing import BaseConverter

from appplatform.access import HEADER as ACCESS_HEADER
from appplatform.access import UNAUTHENTICATED_BODY, UNAUTHENTICATED_CONTENT_TYPE, authenticate
from appplatform.declared import DeclaredApp
from appplatform.guard import BODY_CAP, state_change_refusal
from appplatform.headers import SECURITY_HEADERS_HTMX_APP
from appplatform.jobs import JobsHandler
from app import members, notes, notify, tasks
from app.helpers import member_viewer, plain
from app.notify import HX_REQUIRED_ENDPOINTS, require_hx
from app.responses import build_page, write_page
from app.status import StatusCounter
from app.store import Store
from app.views import HTMX_CONFIG, PHONE_COPY

log = logging.getLogger("app.main")

RECORD_MEMBER_TIMEOUT_S = 5.0
# The methods a runner or a probe could use: the jobs handler answers the 405 itself (`Allow: POST`). A method outside
# this list matches no `/_jobs` rule and follows the unmatched path (Access, then the fixed 405).
JOBS_METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]
JOBS_ENDPOINTS = frozenset({"jobs", "jobs_root"})

# The endpoints that skip Access and everything after it: an explicit allowlist keyed by endpoint and method. Anything
# not listed gets the full chain (fail closed), so `POST /healthz` is not exempt.
EXEMPT = frozenset(
    {("healthz", "GET"), ("healthz", "HEAD")} | {(ep, m) for ep in JOBS_ENDPOINTS for m in JOBS_METHODS}
)

# The method allowlist per endpoint, the source of truth for 405 (Werkzeug adds HEAD to every GET rule, so the rules
# alone cannot make `HEAD /notes` a 405). HEAD only on index, static and healthz; never OPTIONS. A route without an
# entry is refused with 405 for every method. A test pins this table against `app.url_map`.
METHOD_TABLE: dict[str, frozenset[str]] = {
    "healthz": frozenset({"GET", "HEAD"}),
    "index": frozenset({"GET", "HEAD"}),
    "static": frozenset({"GET", "HEAD"}),
    "notes": frozenset({"GET", "POST"}),
    "tasks": frozenset({"POST"}),
    "members": frozenset({"GET"}),
}
_ALLOW_ORDER = ("GET", "HEAD", "POST")
_PROBE_METHODS = ("GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS")
ACCESS_ONLY_ENDPOINTS = frozenset({"static"})  # Access and the method table only: no no-store, no member row
_REFUSAL_TEXT = {
    "forbidden": "forbidden",
    "unsupported_media_type": "unsupported media type",
    "too_large": "too large",
    "bad_request": "bad request",
}
_BAD_ESCAPE = re.compile(rb"%(?![0-9A-Fa-f]{2})")
_READ_CHUNK = 65536


class Verifier(Protocol):
    def verify(self, token: str) -> str: ...


@dataclass
class Deps:
    """What the app needs; tests inject fakes. `verifier` None means every gated request is 401 (fail closed)."""

    verifier: Verifier | None
    jobs: JobsHandler
    pool: Any
    enqueuer: Any
    notifs: Any
    declared_app: DeclaredApp
    static_dir: Path | None
    display_name: str = "App"
    clock: Callable[[], float] = time.time
    record_member_timeout_s: float = RECORD_MEMBER_TIMEOUT_S
    # One per app instance, never module-level: the U+200B status alternation (see app/status.py).
    status_counter: StatusCounter = field(default_factory=StatusCounter)


class RestConverter(BaseConverter):
    """Everything after `/_jobs/`, a leading slash included. Werkzeug's own `path` converter cannot start with `/`, so
    `/_jobs//add-note` would match no rule and fall to Access (a 401 the runner never retries away from)."""

    regex = ".+"
    part_isolating = False


def read_up_to(stream: Any, limit: int) -> bytes:
    """Read until `limit` bytes or EOF (a single `read(n)` may return less): the counting read behind the body caps."""
    buf = bytearray()
    while len(buf) < limit:
        chunk = stream.read(min(_READ_CHUNK, limit - len(buf)))
        if not chunk:
            break
        buf += chunk
    return bytes(buf)


def parse_form(body: bytes) -> MultiDict[str, str] | None:
    """The urlencoded body as a MultiDict, or None when it is malformed the way Go's `ParseForm` refuses it (a bad
    percent escape or a semicolon separator)."""
    if _BAD_ESCAPE.search(body) or b";" in body:
        return None
    try:
        text = body.decode("utf-8", "replace")
        return MultiDict(parse_qsl(text, keep_blank_values=True, separator="&"))
    except ValueError:
        return None


_WORKERS = threading.BoundedSemaphore(8)  # caps abandoned record-member threads when the database stalls


def _bounded(fn: Callable[[], None], timeout_s: float) -> None:
    """Run fn on its own daemon thread and give up after timeout_s (the thread is abandoned, never joined at exit).
    At most 8 such threads exist at once; past that the call is skipped (TimeoutError) instead of piling up."""
    if not _WORKERS.acquire(blocking=False):
        raise TimeoutError("record member busy")
    box: list[BaseException] = []

    def target() -> None:
        try:
            fn()
        except Exception as exc:
            box.append(exc)
        finally:
            _WORKERS.release()

    worker = threading.Thread(target=target, daemon=True, name="record-member")
    worker.start()
    worker.join(timeout_s)
    if worker.is_alive():
        raise TimeoutError("record member timed out")
    if box:
        raise box[0]


def _allow_header(allowed: frozenset[str]) -> str:
    return ", ".join(m for m in _ALLOW_ORDER if m in allowed)


def _endpoint_by_path(app: Flask) -> str | None:
    """The endpoint whose rule matches this path under some method, or None for an unknown path. The method is ignored
    on purpose: a routing-level 405 has no `url_rule`, so the table cannot be keyed from the request."""
    adapter = app.url_map.bind_to_environ(request.environ)
    for method in _PROBE_METHODS:
        try:
            rule, _args = adapter.match(method=method, return_rule=True)
        except MethodNotAllowed:
            continue
        except HTTPException:
            return None
        return rule.endpoint
    return None


def create_app(deps: Deps, *, closers: Sequence[Callable[[], None]] = ()) -> Flask:
    """Build the app. `closers` run through `shutdown`, last first (the pool and the queue client)."""
    app = Flask(__name__, static_folder=None)
    # The app never redirects for a slash: Werkzeug's merge_slashes would 308 `/_jobs//add-note`, and any 3xx from
    # `/_jobs` is a permanent dead-letter for the runner. strict_slashes stays True, so the no-slash `/_jobs` matches
    # no rule (as chi's `/_jobs/*` does not): it takes the unmatched path, Access first, and the router's own redirect
    # for it is never sent (the chain answers before dispatch).
    app.url_map.merge_slashes = False
    app.url_map.converters["rest"] = RestConverter
    # MAX_CONTENT_LENGTH stays unset: it would add a framework 413 on /_jobs. The 413 here is the form guard's own.
    store = Store(deps.pool)
    method_table = dict(METHOD_TABLE)
    app.extensions["deps"] = deps
    app.extensions["store"] = store
    app.extensions["method_table"] = method_table
    app.extensions["closers"] = list(closers)
    app.jinja_env.globals["htmx_config"] = HTMX_CONFIG
    app.jinja_env.globals["copy"] = PHONE_COPY

    def record_member(email: str) -> None:
        """Record the viewer (idempotent). A failure, a pool checkout timeout included, is logged by class only and
        never fails the request; the call is bounded so a stuck database cannot hold the request."""
        viewer = member_viewer()
        if not viewer:
            return
        try:
            _bounded(lambda: store.record_member(viewer), deps.record_member_timeout_s)
        except Exception as exc:
            log.error("record member failed class=%s", type(exc).__name__)

    def form_guard() -> Response | None:
        """Refuse a cross-site, wrong-type or oversized form POST, then parse the body once into `request.form`.

        The body is read here, through a Content-Length check and a counting read of at most BODY_CAP + 1 bytes (so a
        chunked oversize body is a 413 with nothing written). Handlers read only the parsed form. The query string is
        never parsed. A refusal is a short text/plain reply and never reaches the handler or the database.
        """
        refusal = state_change_refusal(
            request.method, list(request.headers.items()), request.host, mode="form"
        )
        if refusal is not None:
            return plain(refusal.status, _REFUSAL_TEXT.get(refusal.code, "refused"))
        body = read_up_to(request.environ["wsgi.input"], BODY_CAP + 1)
        if len(body) > BODY_CAP:
            return plain(413, "too large")
        form = parse_form(body)
        if form is None:
            return plain(400, "bad request")
        request.form = form  # type: ignore[assignment]  # the cached property: handlers read only the parsed form
        return None

    @app.before_request
    def _chain() -> Response | None:
        g.started = time.monotonic()
        rule = request.url_rule
        endpoint = rule.endpoint if rule is not None else None
        method = request.method
        if (endpoint, method) in EXEMPT:
            return None
        table = app.extensions["method_table"]
        allowed = endpoint is not None and method in table.get(endpoint, frozenset())
        g.no_store = not (endpoint in ACCESS_ONLY_ENDPOINTS and allowed)

        email = authenticate(deps.verifier, request.headers.get(ACCESS_HEADER))
        if not email:
            return Response(UNAUTHENTICATED_BODY, status=401, content_type=UNAUTHENTICATED_CONTENT_TYPE)
        g.email = email

        if endpoint is None:  # unknown path, or a routing-level 405: resolve the endpoint by path for `Allow`
            resolved = _endpoint_by_path(app)
            if resolved is None:
                return plain(404, "not found")
            return plain(405, "method not allowed", {"Allow": _allow_header(table.get(resolved, frozenset()))})
        if not allowed:  # matched, but the table does not allow this method (HEAD on a GET-only route)
            return plain(405, "method not allowed", {"Allow": _allow_header(table.get(endpoint, frozenset()))})

        if method == "POST":
            refused = form_guard()
            if refused is not None:
                return refused
            if endpoint in HX_REQUIRED_ENDPOINTS:  # a notify POST without JavaScript: refused before any side effect
                refused = require_hx()
                if refused is not None:
                    return refused
        if endpoint not in ACCESS_ONLY_ENDPOINTS:
            record_member(email)
        return None

    @app.after_request
    def _finish(response: Response) -> Response:
        for name, value in SECURITY_HEADERS_HTMX_APP:
            response.headers[name] = value
        if g.get("no_store", False):
            response.headers["Cache-Control"] = "no-store"
        started = g.get("started")
        elapsed_ms = int((time.monotonic() - started) * 1000) if started is not None else 0
        log.info("request method=%s path=%r status=%d duration_ms=%d", request.method, request.path[:200], response.status_code, elapsed_ms)
        return response

    @app.errorhandler(404)
    def _not_found(_exc: HTTPException) -> Response:
        return plain(404, "not found")

    @app.errorhandler(405)
    def _method_not_allowed(_exc: HTTPException) -> Response:
        return plain(405, "method not allowed")

    @app.errorhandler(413)
    def _too_large(_exc: HTTPException) -> Response:
        return plain(413, "too large")  # only the guard's 4 KiB cap; MAX_CONTENT_LENGTH is never set

    @app.errorhandler(Exception)
    def _failure(exc: Exception) -> Response:
        if isinstance(exc, HTTPException):
            code = exc.code or 500
            return plain(code, "bad request" if code == 400 else "error")
        # Frames only, never the exception message: a driver error can quote a viewer's email or a query value.
        log.error(
            "request panicked method=%s path=%r class=%s frames=%s", request.method, request.path,
            type(exc).__name__, " <- ".join(f"{f.filename}:{f.lineno}:{f.name}" for f in traceback.extract_tb(exc.__traceback__)),
        )
        return plain(500, "internal error")

    @app.route("/healthz", methods=["GET", "HEAD"], provide_automatic_options=False, endpoint="healthz")
    def healthz() -> Response:
        return plain(200, "ok")

    def read_body(n: int) -> bytes:
        return read_up_to(request.environ["wsgi.input"], n)

    def serve_jobs() -> Response:
        """Hand the request to the jobs handler. It sits outside Access, the guard and no-store; `read_body` is called
        by the handler only after the bearer check and never pre-buffers (nothing before it touches the body)."""
        reply = deps.jobs.handle(request.method, request.path, request.headers.get("Authorization"), read_body)
        return Response(reply.body, status=reply.status, headers=reply.headers)

    app.add_url_rule(
        "/_jobs/<rest:rest>", endpoint="jobs", view_func=lambda rest: serve_jobs(), methods=JOBS_METHODS,
        provide_automatic_options=False,
    )
    # `<rest:rest>` needs one character; go-htmx's `/_jobs/*` reaches the handler for the empty rest too.
    app.add_url_rule(
        "/_jobs/", endpoint="jobs_root", view_func=serve_jobs, methods=JOBS_METHODS, provide_automatic_options=False,
    )

    @app.route("/static/<name>", methods=["GET", "HEAD"], provide_automatic_options=False, endpoint="static")
    def serve_static(name: str) -> Response:
        """The committed assets: `no-cache`, a strong sha256 ETag, 304 on a match. An unknown name, a nested path or a
        directory is a text/plain 404 (there is no SPA fallback)."""
        files = deps.static_dir
        if files is None or name in ("", ".", "..") or "\x00" in name:
            return plain(404, "not found")
        path = files / name
        try:
            if not path.is_file():
                return plain(404, "not found")
            body = path.read_bytes()
        except (OSError, ValueError):
            return plain(404, "not found")
        out = Response(body, mimetype=mimetypes.guess_type(name)[0] or "application/octet-stream")
        out.headers["Cache-Control"] = "no-cache"
        out.set_etag(hashlib.sha256(body).hexdigest())
        return out.make_conditional(request)

    @app.route("/", methods=["GET", "HEAD"], provide_automatic_options=False, endpoint="index")
    def index() -> Response:
        notes_section, task_section, phone = build_page()
        return write_page(200, notes_section, task_section, phone)

    notes.register(app)
    tasks.register(app)
    members.register(app)
    notify.register(app)  # only when the declared app has `notifs: true`; it adds its endpoints to the method table
    return app


def shutdown(app: Flask) -> None:
    """Run the closers once, last first; a failing closer is logged by class and never stops the rest."""
    closers: list[Callable[[], None]] = app.extensions["closers"]
    while closers:
        close = closers.pop()
        try:
            close()
        except Exception as exc:
            log.error("shutdown close failed class=%s", type(exc).__name__)


def __getattr__(name: str) -> Any:
    """`gunicorn app.main:wsgi` reads `wsgi` here; the first read runs the startup order (`app.run.build`)."""
    if name == "wsgi":
        try:
            built = run.build()
        except SystemExit as exc:
            # build() already logged the failing step. gunicorn respawns a worker that exits with any code but its own
            # boot-error one, forever; an exception while the worker boots makes the master halt (exit 3), so the
            # container exits and the deploy health check fails.
            raise RuntimeError("startup failed, see the log above") from exc
        globals()["wsgi"] = built
        return built
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")


# app.run imports this module (Deps, create_app) and this module needs app.run only inside __getattr__, so the import
# goes last, after every name app.run takes from here is defined. Either import order works.
from app import run  # noqa: E402
