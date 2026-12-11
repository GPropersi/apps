"""The demo JSON API behind the `/api` gate (go-react `server.go` and `members.go`): me, items, tasks, members.

By the time a handler runs the `/api` middleware has already applied no-store, Access and record-member, and put the
viewer's email in `scope["state"]["email"]`. The POST routes are `async def` adapters: the guard runs first (403, 415 and
a declared-length 413), then the body is read through a counting read of at most `BODY_CAP` bytes (never pre-buffered),
then the blocking store or queue call runs in the threadpool. Failures are logged by class only, never the message
(a driver error can quote a viewer's email or a query value).
"""

import json
import logging
import re
from datetime import timezone
from typing import Any

from fastapi import FastAPI, Request
from starlette.concurrency import run_in_threadpool
from starlette.requests import ClientDisconnect
from starlette.responses import JSONResponse, Response

from appplatform.enqueue import QueueFull
from appplatform.guard import BODY_CAP, state_change_refusal
from appplatform.limiter import WindowLimiter, retry_after_seconds
from app.replies import json_error
from app.store import Item, Store

log = logging.getLogger("app.api")

MAX_TEXT_CODE_POINTS = 200
MAX_MEMBER_SUGGESTIONS = 8
MEMBER_QUERY_MIN = 2
MEMBER_QUERY_MAX = 64
MEMBER_SEARCH_LIMIT = 60
MEMBER_SEARCH_WINDOW_S = 60.0

# Go's `strings.TrimSpace` set (`unicode.IsSpace`); Python's `str.strip()` differs (it also trims U+001C-U+001F).
GO_SPACE = "\t\n\v\f\r \x85\xa0                　"
SURROGATE = re.compile("[\ud800-\udfff]")


def item_json(item: Item) -> dict[str, Any]:
    created = item.created_at.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")  # RFC 3339, whole seconds
    return {"id": item.id, "text": item.text, "created_by": item.created_by, "source": item.source, "created_at": created}


def viewer_email(request: Request) -> str:
    return str(request.scope.get("state", {}).get("email", ""))


def normalize_notify_email(email: str) -> str:
    """The identity in the form 4irl-notifs and the notify tables use: trimmed (Go's set) and lower-cased."""
    return email.strip(GO_SPACE).lower()


def add_phone(out: dict[str, Any], store: Store, email: str, step: str) -> None:
    """Add the phone state to `out`. A failed read (a pool timeout included) never fails the response: it is logged
    (step and class only, never the email) and `phone` is omitted. Blocking: run it in the threadpool."""
    try:
        out["phone"] = store.phone_state(email)
    except Exception as exc:
        log.error("phone state read failed step=%s class=%s", step, type(exc).__name__)


def refuse_state_change(request: Request) -> Response | None:
    """The json guard (POST, PATCH and DELETE alike): 403 cross_site, 415, a declared Content-Length over the cap 413,
    a garbled one 400 `bad_request`."""
    refusal = state_change_refusal(
        request.method, request.headers.items(), request.headers.get("host", ""), mode="json"
    )
    return json_error(refusal.status, refusal.code) if refusal is not None else None


async def read_capped(request: Request) -> bytes | None:
    """Read the body from the ASGI stream, stopping as soon as it passes the cap. None means too large (nothing more is
    pulled from the client); a client that vanishes mid-body yields what arrived, which the caller's parse rejects."""
    buf = bytearray()
    try:
        async for chunk in request.stream():
            buf += chunk
            if len(buf) > BODY_CAP:
                return None
    except ClientDisconnect:
        pass
    return bytes(buf)


def parse_text(body: bytes) -> str | None:
    """The trimmed text of `{"text": "..."}`, or None when the body is not that or the text is not 1-200 code points
    without a NUL (Postgres text cannot hold one)."""
    try:
        # Invalid UTF-8 becomes U+FFFD as in Go's decoder; deep nesting (it fits in 4 KiB) raises RecursionError.
        doc = json.loads(body.decode("utf-8", errors="replace"))
    except (ValueError, RecursionError):
        return None
    raw = doc.get("text") if isinstance(doc, dict) else None
    if not isinstance(raw, str):
        return None
    text = SURROGATE.sub("�", raw).strip(GO_SPACE)  # Go decodes a lone surrogate escape to U+FFFD
    if not 1 <= len(text) <= MAX_TEXT_CODE_POINTS or "\x00" in text:
        return None
    return text


def normalize_member_prefix(q: str) -> str | None:
    """Trimmed and lower-cased q, or None when it is shorter than 2, longer than 64, or holds a character outside
    printable ASCII 0x21-0x7e (checked before lower-casing, so no non-ASCII character folds into ASCII)."""
    p = q.strip(GO_SPACE)
    if not MEMBER_QUERY_MIN <= len(p) <= MEMBER_QUERY_MAX:
        return None
    if any(not 0x21 <= ord(c) <= 0x7E for c in p):
        return None
    return p.lower()


def prefix_upper(prefix: str) -> str:
    """The exclusive upper bound of the prefix range: the last character incremented (0x7e becomes 0x7f)."""
    return prefix[:-1] + chr(ord(prefix[-1]) + 1)


def register_api(app: FastAPI, deps: Any, store: Store) -> None:
    notifs_enabled = bool(deps.declared_app.notifs)
    member_limiter = WindowLimiter(MEMBER_SEARCH_LIMIT, MEMBER_SEARCH_WINDOW_S, clock=lambda: deps.clock())

    async def me(request: Request) -> Response:
        email = viewer_email(request)
        if not email:
            return json_error(401, "unauthenticated")  # unreachable behind the gate; fail closed anyway
        out: dict[str, Any] = {"email": email, "notifs": notifs_enabled}
        if notifs_enabled:
            # The phone section is optional: a failed read never fails the app load; the web reads a missing phone as
            # "status unavailable".
            await run_in_threadpool(add_phone, out, store, normalize_notify_email(email), "me")
        return JSONResponse(out)

    async def list_items() -> Response:
        try:
            rows = await run_in_threadpool(store.list_items)
        except Exception as exc:
            log.error("list items failed class=%s", type(exc).__name__)
            return json_error(500, "internal")
        return JSONResponse({"items": [item_json(row) for row in rows]})

    async def create_item(request: Request) -> Response:
        refused = refuse_state_change(request)
        if refused is not None:
            return refused
        email = viewer_email(request)
        if not email:
            return json_error(401, "unauthenticated")
        body = await read_capped(request)
        if body is None:
            return json_error(413, "too_large")
        text = parse_text(body)
        if text is None:
            return json_error(400, "invalid_text")
        try:
            item = await run_in_threadpool(store.create_item, text, email, "user")
        except Exception as exc:
            log.error("create item failed class=%s", type(exc).__name__)
            return json_error(500, "internal")
        return JSONResponse(item_json(item), status_code=201)

    async def enqueue_task(request: Request) -> Response:
        refused = refuse_state_change(request)
        if refused is not None:
            return refused
        email = viewer_email(request)
        if not email:
            return json_error(401, "unauthenticated")
        if await read_capped(request) is None:  # the body is ignored, but still read so the cap applies
            return json_error(413, "too_large")
        try:
            job_id = await run_in_threadpool(deps.enqueuer.enqueue, "add-note", {"by": email})
        except QueueFull:
            return json_error(429, "queue_full")
        except Exception as exc:
            log.error("enqueue failed job=add-note class=%s", type(exc).__name__)
            return json_error(500, "queue_error")
        return JSONResponse({"id": job_id}, status_code=202)

    async def search_members(request: Request) -> Response:
        viewer = viewer_email(request).strip().lower()
        if not viewer:
            return json_error(401, "unauthenticated")  # unreachable behind the gate; fail closed anyway
        allowed, retry = member_limiter.allow(viewer)
        if not allowed:
            return json_error(429, "rate_limited", headers={"Retry-After": str(retry_after_seconds(retry))})
        members: list[str] = []
        qs = request.query_params.getlist("q")  # the first value, as Go's Query().Get
        prefix = normalize_member_prefix(qs[0] if qs else "")
        if prefix is not None:
            try:
                members = await run_in_threadpool(
                    store.search_members, prefix, prefix_upper(prefix), viewer, MAX_MEMBER_SUGGESTIONS
                )
            except Exception as exc:
                log.error("search members failed class=%s", type(exc).__name__)
                return json_error(500, "internal")
        return JSONResponse({"members": members})

    app.add_api_route("/api/me", me, methods=["GET"], include_in_schema=False)
    app.add_api_route("/api/members", search_members, methods=["GET"], include_in_schema=False)
    app.add_api_route("/api/items", list_items, methods=["GET"], include_in_schema=False)
    app.add_api_route("/api/items", create_item, methods=["POST"], include_in_schema=False)
    app.add_api_route("/api/tasks", enqueue_task, methods=["POST"], include_in_schema=False)
