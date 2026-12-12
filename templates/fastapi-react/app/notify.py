"""The phone-notification routes behind the `/api` gate (go-react `notify.go`, `notify_ntfy.go`, `notify_destinations.go`).

They register only when app.yaml says `notifs: true`; without the flag the paths fall to the gate's JSON 404, after its
401. Each route is an `async def` adapter (guard, normalised identity, counting body read) that hands the blocking store
and delivery-api work to the threadpool. That work signals its early replies with exceptions:

- `_Reply` carries a finished response (409, 429, 404 ...);
- `_Unavailable` is `500 notify_unavailable` (a hub error or no notifier);
- `_Fail` is `500 internal` (a store failure, a pool timeout included).

Failures are logged by step and class or status only: an error text can carry an email, a URL or a secret.
"""

import base64
import hashlib
import json
import logging
import re
import secrets
from dataclasses import replace
from typing import Any

from fastapi import FastAPI, Request
from starlette.concurrency import run_in_threadpool
from starlette.responses import JSONResponse, Response

from appplatform.notifs import (
    DestinationState,
    NotifsError,
    NotifsRetryable,
    NotifsUnconfigured,
    PersonalDestinationInput,
    notifs_app_id,
)
from appplatform.notifs_destination import InvalidLabel, destination_hint, valid_destination
from appplatform.notifs_flow import (
    MSG_NO_DEST_MATCHED,
    MSG_NO_PERSONAL_DST,
    TestLimiter,
    is_notifs_err,
    is_notifs_msg,
    notifs_setup_url,
    notifs_status,
    send_with_publisher,
    test_message,
)
from appplatform.limiter import retry_after_seconds
from app.api import SURROGATE, add_phone, normalize_notify_email, read_capped, refuse_state_change, viewer_email
from app.replies import json_error
from app.store import Destination, Store

log = logging.getLogger("app.notify")

TEST_COOLDOWN_S = 30.0  # how long one person waits between test sends to the same target
MAX_DESTINATIONS = 10
SIGNING_SECRET_LEN = 32
TEST_BODY = "Notifications will reach you here."
_INT64_MAX = (1 << 63) - 1
_ID_SYNTAX = re.compile(r"[+-]?[0-9]+")  # Go's ParseInt base 10


class _Reply(Exception):
    def __init__(self, response: Response):
        self.response = response


class _Unavailable(Exception):
    """`notify_unavailable`; `cause` None means no notifier is configured."""

    def __init__(self, step: str, cause: BaseException | None):
        self.step = step
        self.cause = cause


class _Fail(Exception):
    """`internal`; `cause` is only ever logged by class."""

    def __init__(self, step: str, cause: BaseException):
        self.step = step
        self.cause = cause


class _TooManyDestinations(Exception):
    """The in-transaction signal that the cap was reached (answered 409, nothing created)."""


def _email_digest(email: str) -> str:
    """The bounded, non-identifying token that stands for an email in an idempotency key."""
    return hashlib.sha256(email.encode("utf-8", errors="surrogatepass")).hexdigest()[:16]


def _path_id(raw: str) -> int | None:
    if _ID_SYNTAX.fullmatch(raw) is None or len(raw) > 30:  # int() refuses very long digit strings; none is in range
        return None
    n = int(raw)
    return n if 1 <= n <= _INT64_MAX else None


def _destination_json(d: Destination) -> dict[str, Any]:
    """D from the wire contract. It never carries the URL or a signing secret."""
    return {"id": d.id, "kind": d.kind, "label": d.label, "hint": d.hint, "stale": d.stale}


def _string_field(doc: dict[str, Any], key: str) -> str | None:
    """A JSON string member (absent or null is empty, as Go's decoder leaves it); None when it is not a string."""
    value = doc.get(key)
    if value is None:
        return ""
    return SURROGATE.sub("�", value) if isinstance(value, str) else None


def register_notify(app: FastAPI, deps: Any, store: Store) -> None:
    """Register the 8 routes when the declared app has `notifs` on; otherwise register nothing (fail closed)."""
    if not deps.declared_app.notifs:
        return
    notifier = deps.notifs
    app_name = deps.declared_app.name
    try:
        app_id = notifs_app_id(deps.declared_app.notifs_id)
    except ValueError:
        app_id = ""  # no notifier is built for an invalid id, so no setup link is ever made from it
    limiter = TestLimiter(TEST_COOLDOWN_S, clock=lambda: deps.clock())

    def setup_url(user_id: str) -> str:
        return notifs_setup_url(app_id, user_id, app_name)

    def test_title() -> str:
        return app_name + " test notification"

    def now_ns() -> int:
        return int(deps.clock() * 1_000_000_000)

    def rate_limited(wait: float | None = None) -> _Reply:
        headers = {"Retry-After": str(retry_after_seconds(wait))} if wait is not None else None
        return _Reply(json_error(429, "rate_limited", headers=headers))

    def with_phone(out: dict[str, Any], email: str, step: str) -> Response:
        add_phone(out, store, email, step)
        return JSONResponse(out)

    def read(step: str, fn: Any, *args: Any) -> Any:
        try:
            return fn(*args)
        except Exception as exc:
            raise _Fail(step, exc) from None

    async def run(request: Request, fn: Any, *args: Any) -> Response:
        try:
            return await run_in_threadpool(fn, *args)
        except _Reply as reply:
            return reply.response
        except _Fail as fail:
            log.error(
                "request failed method=%s path=%s step=%s class=%s",
                request.method, request.url.path, fail.step, type(fail.cause).__name__,
            )
            return json_error(500, "internal")
        except _Unavailable as unavailable:
            cause = unavailable.cause
            if isinstance(cause, NotifsError):
                detail = f"status={cause.status}"
            elif isinstance(cause, NotifsUnconfigured):
                detail = "class=unconfigured"
            elif cause is None:
                detail = "class=no_client"
            else:
                detail = "class=unavailable"
            log.error(
                "notify failed method=%s path=%s step=%s %s", request.method, request.url.path, unavailable.step, detail
            )
            return json_error(500, "notify_unavailable")
        except Exception as exc:  # anything unforeseen is still the JSON 500, never the framework's plain-text one
            log.error(
                "request failed method=%s path=%s step=unexpected class=%s",
                request.method, request.url.path, type(exc).__name__,
            )
            return json_error(500, "internal")

    def identity(request: Request) -> str | Response:
        email = normalize_notify_email(viewer_email(request))
        return email if email else json_error(401, "unauthenticated")

    async def preamble(request: Request) -> tuple[str, bytes] | Response:
        """The start of every write: the guard, the normalised identity, then the capped body (ignored by most routes,
        but read so the 4 KiB cap answers 413)."""
        refused = refuse_state_change(request)
        if refused is not None:
            return refused
        email = identity(request)
        if isinstance(email, Response):
            return email
        body = await read_capped(request)
        if body is None:
            return json_error(413, "too_large")
        return email, body

    def stored_ntfy_user(email: str, step: str) -> str:
        """The person's ntfy id; a person who is not set up is the 409 reply."""
        stored = read(step, store.get_ntfy_user_id, email)
        if not stored:
            raise _Reply(json_error(409, "ntfy_not_set_up"))
        return stored

    def own_destination(email: str, raw_id: str) -> Destination:
        """The row scoped to the caller's email. Missing, non-numeric or another person's is 404 `not_found`, never 403."""
        dest_id = _path_id(raw_id)
        if dest_id is None:
            raise _Reply(json_error(404, "not_found"))
        row = read("get destination", store.get_own_destination, dest_id, email)
        if row is None:
            raise _Reply(json_error(404, "not_found"))
        return row

    # ---- ntfy ---------------------------------------------------------------------------------------------------------

    def ntfy_setup(email: str) -> Response:
        """Set the person up for phone push, or return the existing setup (password null).

        Provision runs inside one transaction under the per-person advisory lock: a concurrent first call waits, then
        sees the stored id and never provisions again (a second provision would issue a fresh password and invalidate
        the first). It holds one pooled connection for one bounded notifs call; the pool is 2 connections against a role
        limit of 3, so do not raise it. If provision succeeds but the local write (or the commit) then fails, the answer
        is 500 internal and the one-time password is lost (never logged or returned): tap Set up again (the repeat
        provision returns password null and writes the missing row), then Generate for a new password.
        """
        if notifier is None:
            raise _Unavailable("ntfy", None)
        try:
            with store.transaction() as tx:
                tx.lock_notifs_email(email)
                current = tx.get_ntfy_user_id(email)
                if current:
                    user_id, password = current, ""
                else:
                    provisioned = notifier.provision(email)
                    if not provisioned.user_id:
                        raise NotifsRetryable("notifs provision: no user id")
                    tx.set_ntfy_user_id(email, provisioned.user_id)
                    user_id, password = provisioned.user_id, provisioned.password
        except Exception as exc:
            if is_notifs_err(exc):
                raise _Unavailable("ntfy provision", exc) from None
            raise _Fail("ntfy provision store", exc) from None
        out: dict[str, Any] = {"user_id": user_id, "setup_url": setup_url(user_id), "password": password or None}
        return with_phone(out, email, "ntfy")

    def ntfy_reset(email: str) -> Response:
        stored = stored_ntfy_user(email, "ntfy reset user")
        if notifier is None:
            raise _Unavailable("ntfy reset", None)
        try:
            res = notifier.reset_password(email)
        except Exception as exc:
            status = notifs_status(exc)
            if status == 404:
                raise _Reply(json_error(409, "ntfy_not_set_up")) from None
            if status == 429:
                raise _Reply(json_error(429, "rate_limited")) from None
            raise _Unavailable("ntfy reset", exc) from None
        if not res.password:
            # The old password is already invalid: never show the person a blank one.
            raise _Unavailable("ntfy reset", NotifsRetryable("notifs reset: empty password"))
        out: dict[str, Any] = {"password": res.password, "setup_url": setup_url(res.user_id or stored)}
        return with_phone(out, email, "ntfy reset")

    def ntfy_test(email: str) -> Response:
        # Preconditions come before the limiter so they never start the cooldown.
        stored_ntfy_user(email, "ntfy test user")
        if notifier is None:
            raise _Unavailable("ntfy test", None)
        allowed, wait = limiter.allow(email + "|ntfy")
        if not allowed:
            raise rate_limited(wait)
        message = test_message(
            test_title(), TEST_BODY, email, "ntfy", "ntfy-" + _email_digest(email), None, now_ns()
        )
        try:
            send_with_publisher(notifier, message)
        except Exception as exc:
            if is_notifs_msg(exc, MSG_NO_DEST_MATCHED):
                raise _Reply(json_error(409, "ntfy_not_set_up")) from None
            if notifs_status(exc) == 429:
                raise _Reply(json_error(429, "rate_limited")) from None
            raise _Unavailable("ntfy test", exc) from None
        return with_phone({}, email, "ntfy test")

    # ---- destinations -------------------------------------------------------------------------------------------------

    def destinations_list(email: str) -> Response:
        rows = read("list destinations", store.list_destinations, email)
        return JSONResponse({"destinations": [_destination_json(d) for d in rows]})

    def create_failed(exc: Exception) -> _Reply | _Unavailable:
        """A delivery-api 400 is the person's URL (public-address rule or not); anything else is notify_unavailable."""
        if isinstance(exc, NotifsError) and exc.status == 400:
            code = "url_not_public" if "must resolve to public addresses" in exc.message else "invalid_url"
            return _Reply(json_error(400, code))
        return _Unavailable("create destination", exc)

    def destination_create(email: str, payload: bytes) -> Response:
        """Add a Discord or webhook destination.

        The count check, the remote create and the insert all run in one transaction under the per-person advisory
        lock, so concurrent adds cannot pass the cap together. If the remote destination was created but the local
        insert or the commit fails, the remote one is deleted again (best effort). Known limits: a create that fails
        ambiguously (a timeout after delivery-api stored it) leaves no id to clean up, and a commit that errors after
        committing makes the cleanup delete the remote copy of a stored row; the check and test routes then mark that
        row stale, so the person re-adds it. A webhook's signing_secret is generated here, sent to delivery-api and
        returned once in the 201; it is never stored or logged.
        """
        invalid_url = _Reply(json_error(400, "invalid_url"))
        try:
            doc = json.loads(payload.decode("utf-8", errors="replace"))
        except (ValueError, RecursionError):
            raise invalid_url from None
        if not isinstance(doc, dict):
            raise invalid_url
        kind, label, url = (_string_field(doc, key) for key in ("kind", "label", "url"))
        if kind not in ("discord", "webhook") or label is None or url is None:
            raise invalid_url
        try:
            clean_label = valid_destination(kind, label, url)
        except InvalidLabel:
            raise _Reply(json_error(400, "invalid_label")) from None
        except Exception:  # anything unforeseen fails closed as invalid_url
            raise invalid_url from None
        if notifier is None:
            raise _Unavailable("create destination", None)

        signing_secret = ""
        if kind == "discord":
            secrets_in = {"webhook_url": url}
        else:
            signing_secret = base64.urlsafe_b64encode(secrets.token_bytes(SIGNING_SECRET_LEN)).rstrip(b"=").decode()
            secrets_in = {"url": url, "signing_secret": signing_secret}
        dest_in = PersonalDestinationInput(label=clean_label, type=kind, secrets=secrets_in)

        notifs_id = 0
        create_err: Exception | None = None
        try:
            with store.transaction() as tx:
                tx.lock_notifs_email(email)
                if tx.count_destinations(email) >= MAX_DESTINATIONS:
                    raise _TooManyDestinations
                try:
                    notifs_id = notifier.create_personal_destination(email, dest_in)
                except Exception as exc:
                    create_err = exc
                    raise
                row = tx.insert_destination(email, notifs_id, kind, clean_label, destination_hint(url))
        except _TooManyDestinations:
            raise _Reply(json_error(409, "too_many_destinations")) from None
        except Exception as exc:
            if create_err is not None:
                raise create_failed(create_err) from None
            if notifs_id:
                # The remote destination exists but was not stored: remove it so it is not orphaned.
                try:
                    notifier.delete_personal_destination(email, notifs_id)
                except Exception as cleanup_exc:
                    log.warning(
                        "notify cleanup failed step=%s status=%d", "delete orphan destination", notifs_status(cleanup_exc)
                    )
            raise _Fail("store destination", exc) from None
        out: dict[str, Any] = {"destination": _destination_json(row)}
        if signing_secret:
            out["signing_secret"] = signing_secret
        add_phone(out, store, email, "create destination")
        return JSONResponse(out, status_code=201)

    def destination_check(email: str, raw_id: str) -> Response:
        """Re-check a stale destination: a deliverable one is un-staled. Only a stale row asks the notifier; a non-stale
        row answers unchanged with no remote call."""
        d = own_destination(email, raw_id)
        gone = False
        if d.stale:
            if notifier is None:
                raise _Unavailable("check destination", None)
            try:
                found = notifier.lookup_personal_destinations(email, [d.notifs_id])
            except Exception as exc:
                raise _Unavailable("check destination", exc) from None
            state = found.get(d.notifs_id, DestinationState.UNDELIVERABLE)
            if state == DestinationState.GONE:
                # Absent from a successful lookup: deleted in notifications, so drop the local row.
                if read("delete gone destination", store.delete_own_destination, d.id, email) == 0:
                    raise _Reply(json_error(404, "not_found"))  # deleted concurrently
                gone = True
            elif state == DestinationState.DELIVERABLE:
                # Only a deliverable id clears the flag; an undeliverable one stays stale and still answers 200.
                if read("clear stale", store.set_own_destination_stale, False, d.id, email) == 0:
                    raise _Reply(json_error(404, "not_found"))
                d = replace(d, stale=False)
        out: dict[str, Any] = {"destination": _destination_json(d)}
        if gone:
            out["gone"] = True
        return with_phone(out, email, "check destination")

    def destination_delete(email: str, raw_id: str) -> Response:
        """Remove the remote destination first, then the local row. A failed remote delete keeps the row so the person
        can retry; a remote 404 counts as already gone, so if the local delete then fails the retry succeeds."""
        d = own_destination(email, raw_id)
        if notifier is None:
            raise _Unavailable("delete destination", None)
        try:
            notifier.delete_personal_destination(email, d.notifs_id)
        except Exception as exc:
            if notifs_status(exc) != 404:
                raise _Unavailable("delete destination", exc) from None
        read("delete destination row", store.delete_own_destination, d.id, email)
        return with_phone({}, email, "delete destination")

    def stale_after_rejected_test(email: str, d: Destination) -> _Reply | _Unavailable:
        """Mark the destination stale only when the lookup confirms it is not deliverable."""
        try:
            found = notifier.lookup_personal_destinations(email, [d.notifs_id])
        except Exception as exc:
            return _Unavailable("destination test lookup", exc)
        state = found.get(d.notifs_id, DestinationState.UNDELIVERABLE)
        if state == DestinationState.DELIVERABLE:
            return _Unavailable("destination test", RuntimeError("rejected but deliverable"))
        if state == DestinationState.GONE:
            # Deleted in notifications: drop the local row; the web treats 404 as "row gone". 0 rows answers the same 404.
            read("delete gone destination", store.delete_own_destination, d.id, email)
            return _Reply(json_error(404, "not_found"))
        if read("stale destination", store.set_own_destination_stale, True, d.id, email) == 0:
            return _Reply(json_error(404, "not_found"))  # deleted concurrently
        return _Reply(json_error(409, "destination_stale"))

    def destination_test(email: str, raw_id: str) -> Response:
        d = own_destination(email, raw_id)
        # Preconditions come before the limiter so they never start the cooldown.
        if d.stale:
            raise _Reply(json_error(409, "destination_stale"))
        if notifier is None:
            raise _Unavailable("destination test", None)
        target = f"dst-{d.id}"
        allowed, wait = limiter.allow(email + "|" + target)
        if not allowed:
            raise rate_limited(wait)
        message = test_message(
            test_title(), TEST_BODY, email, "personal", f"{target}-{_email_digest(email)}", [d.notifs_id], now_ns()
        )
        try:
            notifier.send(message)
        except Exception as exc:
            if is_notifs_msg(exc, MSG_NO_PERSONAL_DST):
                raise stale_after_rejected_test(email, d) from None
            if notifs_status(exc) == 429:
                raise _Reply(json_error(429, "rate_limited")) from None
            # Any other 422 and every 409 land here: a delivery-api config problem must not stale a good destination.
            raise _Unavailable("destination test", exc) from None
        return with_phone({}, email, "destination test")

    # ---- the async adapters -------------------------------------------------------------------------------------------

    async def list_route(request: Request) -> Response:
        email = identity(request)
        if isinstance(email, Response):
            return email
        return await run(request, destinations_list, email)

    async def write_route(request: Request, fn: Any, *extra: Any) -> Response:
        pre = await preamble(request)
        if isinstance(pre, Response):
            return pre
        return await run(request, fn, pre[0], *extra)

    async def ntfy_route(request: Request) -> Response:
        return await write_route(request, ntfy_setup)

    async def ntfy_reset_route(request: Request) -> Response:
        return await write_route(request, ntfy_reset)

    async def ntfy_test_route(request: Request) -> Response:
        return await write_route(request, ntfy_test)

    async def create_route(request: Request) -> Response:
        pre = await preamble(request)
        if isinstance(pre, Response):
            return pre
        return await run(request, destination_create, pre[0], pre[1])

    async def check_route(request: Request) -> Response:
        return await write_route(request, destination_check, request.path_params["id"])

    async def test_route(request: Request) -> Response:
        return await write_route(request, destination_test, request.path_params["id"])

    async def delete_route(request: Request) -> Response:
        return await write_route(request, destination_delete, request.path_params["id"])

    routes = [
        ("/api/notify/destinations", list_route, "GET"),
        ("/api/notify/destinations", create_route, "POST"),
        ("/api/notify/destinations/{id}/check", check_route, "POST"),
        ("/api/notify/destinations/{id}/test", test_route, "POST"),
        ("/api/notify/destinations/{id}", delete_route, "DELETE"),
        ("/api/notify/ntfy", ntfy_route, "POST"),
        ("/api/notify/ntfy/reset", ntfy_reset_route, "POST"),
        ("/api/notify/ntfy/test", ntfy_test_route, "POST"),
    ]
    for path, endpoint, method in routes:
        app.add_api_route(path, endpoint, methods=[method], include_in_schema=False)
