"""The FastAPI app: platform routes, the `/api` gate, security headers and the request log (go-react `server.go`).

Edge note: Cloudflare's Traefik errors middleware replaces 502-504 bodies with the platform down page, so this app
answers its own failures with 4xx or 500 and never with 502, 503 or 504.

Middleware order, outermost first: security headers, request log (also turns an unhandled exception into a 500), the
`/api` gate (no-store, Access, record-member), then routing. No FastAPI endpoint pre-buffers a request body. The demo
routes (me, items, tasks, members) live in `app.api` and the SPA fallback in `app.spa`.
"""

import logging
import time
import traceback
from collections.abc import AsyncIterator, Callable, Sequence
from contextlib import asynccontextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Protocol

import anyio
import anyio.from_thread
import anyio.to_thread
from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from starlette.concurrency import run_in_threadpool
from starlette.datastructures import Headers
from starlette.exceptions import HTTPException as StarletteHTTPException
from starlette.responses import PlainTextResponse, Response
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from appplatform.access import HEADER as ACCESS_HEADER
from appplatform.access import UNAUTHENTICATED_BODY, UNAUTHENTICATED_CONTENT_TYPE, authenticate
from appplatform.declared import DeclaredApp
from appplatform.headers import SECURITY_HEADERS_JSON_APP
from appplatform.jobs import JobsHandler
from app.api import register_api
from app.notify import register_notify
from app.replies import is_api_path, json_error
from app.spa import SpaApp
from app.store import Store

log = logging.getLogger("app.main")

RECORD_MEMBER_TIMEOUT_S = 5.0
# Every method the runner or a probe could use: the jobs handler answers the 405 itself (`Allow: POST`).
JOBS_METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "TRACE"]


class Verifier(Protocol):
    def verify(self, token: str) -> str: ...


@dataclass
class Deps:
    """What the app needs; tests inject fakes. `verifier` None means every `/api` request is 401 (fail closed)."""

    verifier: Verifier | None
    jobs: JobsHandler
    pool: Any
    enqueuer: Any
    notifs: Any
    declared_app: DeclaredApp
    static_dir: Path | None
    clock: Callable[[], float] = time.time


class SecurityHeadersMiddleware:
    """Sets the security headers on every response, including the ones the inner layers produce for errors."""

    def __init__(self, app: ASGIApp, headers: Sequence[tuple[str, str]] = SECURITY_HEADERS_JSON_APP):
        self.app = app
        self._headers = [(k.lower().encode("latin-1"), v.encode("latin-1")) for k, v in headers]
        self._names = {k for k, _ in self._headers}

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        async def send_with_headers(message: Message) -> None:
            if message["type"] == "http.response.start":
                kept = [(k, v) for k, v in message.get("headers", []) if k.lower() not in self._names]
                message = {**message, "headers": kept + self._headers}
            await send(message)

        await self.app(scope, receive, send_with_headers)


class RequestLogMiddleware:
    """One line per request: method, path without the query, status and duration. No email, no header values.

    An unhandled exception is logged (class and traceback, never a header) and answered 500, never 502-504.
    """

    def __init__(self, app: ASGIApp):
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        started = time.monotonic()
        status = 0

        async def send_logged(message: Message) -> None:
            nonlocal status
            if message["type"] == "http.response.start":
                status = message["status"]
            await send(message)

        try:
            await self.app(scope, receive, send_logged)
        except Exception as exc:
            # Frames only, never the exception message: a driver error can quote a viewer's email or a query value.
            log.error(
                "request panicked method=%s path=%r class=%s frames=%s", scope["method"], scope["path"],
                type(exc).__name__, "".join(traceback.format_tb(exc.__traceback__)).strip(),
            )
            if status == 0:
                await json_error(500, "internal")(scope, receive, send_logged)
        finally:
            log.info(
                "request method=%s path=%r status=%d duration_ms=%d",
                scope["method"], scope["path"], status or 200, int((time.monotonic() - started) * 1000),
            )


class ApiGateMiddleware:
    """For `/api` paths only: no-store, then Access (401 without identity), then record-member, then routing.

    It is one ASGI layer rather than a route dependency so that unknown paths and wrong methods get the same gate and
    record the viewer too (go-react `api.Use(noStore, Auth, recordMember)` wraps its NotFound and MethodNotAllowed). A
    401 records nothing. It never reads the request body.
    """

    def __init__(self, app: ASGIApp, verifier: Verifier | None, store: Store):
        self.app = app
        self._verifier = verifier
        self._store = store

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http" or not is_api_path(scope["path"]):
            await self.app(scope, receive, send)
            return

        async def send_no_store(message: Message) -> None:
            if message["type"] == "http.response.start":
                kept = [(k, v) for k, v in message.get("headers", []) if k.lower() != b"cache-control"]
                message = {**message, "headers": kept + [(b"cache-control", b"no-store")]}
            await send(message)

        token = Headers(scope=scope).get(ACCESS_HEADER)
        email = await run_in_threadpool(authenticate, self._verifier, token)
        if not email:
            reply = Response(UNAUTHENTICATED_BODY, status_code=401, media_type=UNAUTHENTICATED_CONTENT_TYPE)
            await reply(scope, receive, send_no_store)
            return
        scope.setdefault("state", {})["email"] = email
        await self._record_member(email)
        await self.app(scope, receive, send_no_store)

    async def _record_member(self, email: str) -> None:
        """Record the viewer (idempotent). A failure, including a pool checkout timeout, is logged by class only and
        never fails the request; the call is bounded and shielded from a client disconnect (go: WithoutCancel)."""
        viewer = email.strip().lower()
        if not viewer:
            return
        try:
            with anyio.CancelScope(shield=True), anyio.fail_after(RECORD_MEMBER_TIMEOUT_S):
                # abandon_on_cancel so the 5s bound holds even while a thread waits on the pool or the database.
                await anyio.to_thread.run_sync(self._store.record_member, viewer, abandon_on_cancel=True)
        except Exception as exc:
            log.error("record member failed class=%s", type(exc).__name__)


def create_app(deps: Deps, *, closers: Sequence[Callable[[], None]] = ()) -> FastAPI:
    """Build the app. `closers` run at shutdown, last first (the pool and the queue client)."""

    @asynccontextmanager
    async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
        try:
            yield
        finally:
            for close in reversed(list(closers)):
                try:
                    await run_in_threadpool(close)
                except Exception as exc:
                    log.error("shutdown close failed class=%s", type(exc).__name__)

    app = FastAPI(redirect_slashes=False, docs_url=None, redoc_url=None, openapi_url=None, lifespan=lifespan)
    app.state.deps = deps
    app.state.store = Store(deps.pool)

    @app.exception_handler(StarletteHTTPException)
    async def http_error(request: Request, exc: StarletteHTTPException) -> Response:
        status = exc.status_code
        if is_api_path(request.scope["path"]):
            code = {404: "not_found", 405: "method_not_allowed"}.get(status, "internal" if status >= 500 else "bad_request")
            return json_error(status, code, headers=exc.headers)
        text = {404: "not found", 405: "method not allowed"}.get(status, "error")
        return PlainTextResponse(text + "\n", status_code=status, headers=exc.headers)

    @app.exception_handler(RequestValidationError)
    async def invalid_request(request: Request, _exc: RequestValidationError) -> Response:
        # Bodies are parsed by hand from the capped stream, so this is a fallback; never the default 422.
        is_create = request.method == "POST" and request.scope["path"] == "/api/items"
        return json_error(400, "invalid_text" if is_create else "bad_request")

    async def healthz() -> Response:
        return PlainTextResponse("ok\n")

    app.add_api_route("/healthz", healthz, methods=["GET", "HEAD"], include_in_schema=False)

    async def jobs_endpoint(request: Request) -> Response:
        """Hand the request to the jobs handler. It sits outside Access, the guard and no-store.

        `read_body` is invoked by the handler only after the bearer check: it pulls from the ASGI stream through the
        event loop (never pre-buffered) and returns up to n bytes, reading until n bytes or EOF.
        """

        async def read_up_to(n: int) -> bytes:
            buf = bytearray()
            async for chunk in request.stream():
                buf += chunk
                if len(buf) >= n:
                    break
            return bytes(buf[:n])

        def read_body(n: int) -> bytes:
            return anyio.from_thread.run(read_up_to, n)

        reply = await run_in_threadpool(
            deps.jobs.handle, request.method, request.scope["path"], request.headers.get("authorization"), read_body
        )
        return Response(reply.body, status_code=reply.status, headers=reply.headers)

    app.add_api_route("/_jobs/{rest:path}", jobs_endpoint, methods=JOBS_METHODS, include_in_schema=False)
    register_api(app, deps, app.state.store)
    register_notify(app, deps, app.state.store)  # registers nothing unless app.yaml says `notifs: true`
    if deps.static_dir is not None:
        # The SPA is the router's fallback, so a registered route (healthz, jobs, api) always wins over it.
        app.router.default = SpaApp(deps.static_dir, app.router.default)

    # add_middleware puts the last-added outermost.
    app.add_middleware(ApiGateMiddleware, verifier=deps.verifier, store=app.state.store)
    app.add_middleware(RequestLogMiddleware)
    app.add_middleware(SecurityHeadersMiddleware)
    return app


def __getattr__(name: str) -> Any:
    """`uvicorn app.main:asgi` reads `asgi` here; the first read runs the startup order (`app.run.build`)."""
    if name == "asgi":
        built = run.build()
        globals()["asgi"] = built
        return built
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")


# app.run imports this module (Deps, create_app) and this module needs app.run only inside __getattr__, so the import
# goes last, after every name app.run takes from here is defined. Either import order works.
from app import run  # noqa: E402
