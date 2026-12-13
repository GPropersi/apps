"""The phone-notification routes (go-htmx `notify.go`, `notify_ntfy.go`, `notify_destinations.go`).

They register only when app.yaml says `notifs: true`; without the flag the paths are unknown to the router, so they answer
401 without identity and the fixed 404 with it (and are absent from the method table). Every POST needs `HX-Request: true`
(`require_hx` in the chain, after the form guard and before record-member): without JavaScript the reply is a header-less
400 and nothing is written.

Replies are htmx fragments (see `responses.py`). A handler stops early by raising `_Done` with the finished response.
Failures are logged by step and class or status only: an error text can carry an email, a URL or a secret. The Go handlers
run their one-time-secret sections on a context detached from the request; a WSGI handler is not cancelled when the client
disconnects, so there is nothing to detach here.
"""

import base64
import functools
import hashlib
import logging
import re
import secrets
from collections.abc import Callable
from dataclasses import replace
from typing import Any

from flask import Flask, Response, current_app, request

from appplatform.limiter import retry_after_seconds
from appplatform.notifs import (
    DestinationState,
    NotifsError,
    NotifsRetryable,
    NotifsUnconfigured,
    PersonalDestinationInput,
)
from appplatform.notifs_destination import destination_hint, valid_destination
from appplatform.notifs_flow import (
    MSG_NO_DEST_MATCHED,
    MSG_NO_PERSONAL_DST,
    TestLimiter,
    is_notifs_err,
    is_notifs_msg,
    notifs_status,
    send_with_publisher,
    test_message,
)
from app.helpers import deps, member_viewer, plain, store
from app.phone import destination_view, phone_body, read_phone_state, setup_url
from app.responses import fragment, fragment_error
from app.store import Destination
from app.views import (
    DEST_ADDED_TEXT, DEST_ALREADY_WORKING_TEXT, DEST_LABEL_ERR_TEXT, DEST_LIMIT_TEXT, DEST_NOT_FOUND_TEXT,
    DEST_REMOVED_TEXT, DEST_STALE_TEXT, DEST_STILL_STALE_TEXT, DEST_URL_INVALID_TEXT, DEST_URL_NOT_PUBLIC_TEXT,
    DEST_WORKING_TEXT, NOTIFY_UNAVAILABLE_TEXT, NTFY_NOT_SET_UP_TEXT, PHONE_INTERNAL_TEXT, PHONE_UNKNOWN_TEXT,
    RATE_LIMITED_TEXT, TEST_SENT_PHONE_TEXT, NtfySecret, WebhookSecret, dest_test_sent_text, render_macro,
)

log = logging.getLogger("app.notify")

TEST_COOLDOWN_S = 30.0  # how long one person waits between test sends to the same target
MAX_DESTINATIONS = 10
SIGNING_SECRET_LEN = 32
TEST_BODY = "Notifications will reach you here."
_INT64_MAX = (1 << 63) - 1
_ID_SYNTAX = re.compile(r"[+-]?[0-9]+")  # Go's ParseInt base 10
_GOOD_URL = {"discord": "https://discord.com/api/webhooks/1/x", "webhook": "https://example.com/hook"}

# endpoint -> (rule, methods). The method table gets these entries only when the app declares `notifs: true`.
NOTIFY_ROUTES = {
    "notify": ("/notify", ("GET",)),
    "notify_ntfy": ("/notify/ntfy", ("POST",)),
    "notify_ntfy_reset_confirm": ("/notify/ntfy/reset-confirm", ("GET",)),
    "notify_ntfy_reset": ("/notify/ntfy/reset", ("POST",)),
    "notify_ntfy_test": ("/notify/ntfy/test", ("POST",)),
    "notify_destinations": ("/notify/destinations", ("POST",)),
    "notify_destination_remove_confirm": ("/notify/destinations/<dest_id>/remove-confirm", ("GET",)),
    "notify_destination_check": ("/notify/destinations/<dest_id>/check", ("POST",)),
    "notify_destination_test": ("/notify/destinations/<dest_id>/test", ("POST",)),
    "notify_destination_remove": ("/notify/destinations/<dest_id>/remove", ("POST",)),
}
NOTIFY_METHODS = {endpoint: frozenset(methods) for endpoint, (_rule, methods) in NOTIFY_ROUTES.items()}
HX_REQUIRED_ENDPOINTS = frozenset(endpoint for endpoint, methods in NOTIFY_METHODS.items() if "POST" in methods)


def require_hx() -> Response | None:
    """Refuse a notify POST that did not come from htmx (JavaScript off) with a header-less 400 before any side effect."""
    if request.headers.get("HX-Request") != "true":
        return plain(400, "JavaScript required")
    return None


class _Done(Exception):
    """An early, finished reply."""

    def __init__(self, response: Response):
        self.response = response


def _render(macro: str, *args: Any) -> str:
    return render_macro("phone.html", macro, *args)


def _status_text(text: str) -> str:
    return deps().status_counter.next(text)


def _phone_fail(status: int, message: str) -> Response:
    """A server-side phone error, written into #phone-alert."""
    return fragment_error(status, "#phone-alert", _render("phone_alert_fragment", message))


def _test_fail(status: int, message: str, headers: dict[str, str] | None = None) -> Response:
    """A test send's 409/429, written into #test-status with the alternating suffix like every status write."""
    out = fragment_error(status, "#test-status", _render("test_status_content", _status_text(message)))
    for name, value in (headers or {}).items():
        out.headers[name] = value
    return out


def _internal(step: str, exc: BaseException) -> Response:
    """500 `internal`; logs the step and the error class only."""
    log.error("request failed method=%s path=%r step=%s class=%s", request.method, request.path, step, type(exc).__name__)
    return _phone_fail(500, PHONE_INTERNAL_TEXT)


def _unavailable(step: str, exc: BaseException | None) -> Response:
    """500 `notify_unavailable`; logs the step and the status code or class only. A None `exc` means no notifier."""
    if isinstance(exc, NotifsError):
        detail = f"status={exc.status}"
    elif isinstance(exc, NotifsUnconfigured):
        detail = "class=unconfigured"
    elif exc is None:
        detail = "class=no_client"
    else:
        detail = "class=unavailable"
    log.error("notify failed method=%s path=%r step=%s %s", request.method, request.path, step, detail)
    return _phone_fail(500, NOTIFY_UNAVAILABLE_TEXT)


def _email() -> str:
    """The identity of a phone request; the 401 is unreachable behind Access but fails closed."""
    email = member_viewer()
    if not email:
        raise _Done(plain(401, "unauthenticated"))
    return email


def _notifier() -> Any:
    return deps().notifs


def _email_digest(email: str) -> str:
    """The bounded, non-identifying token that stands for an email in an idempotency key."""
    return hashlib.sha256(email.encode("utf-8", errors="surrogatepass")).hexdigest()[:16]


def _now_ns() -> int:
    return int(deps().clock() * 1_000_000_000)


def _test_title() -> str:
    return deps().declared_app.name + " test notification"


def _limiter() -> TestLimiter:
    """The test-send cooldown of this app instance (one per app, never module-level)."""
    limiter: TestLimiter = current_app.extensions["test_limiter"]
    return limiter


def _view(fn: Callable[..., Response]) -> Callable[..., Response]:
    """Run a handler; `_Done` is its early reply, anything unforeseen is the `internal` fragment (never a bare 500)."""

    @functools.wraps(fn)
    def wrapper(**kwargs: Any) -> Response:
        try:
            return fn(**kwargs)
        except _Done as done:
            return done.response
        except Exception as exc:
            return _internal("unexpected", exc)

    return wrapper


# ---- the phone body and the mutation reply -------------------------------------------------------------------------


def _phone_mutated(
    email: str, step: str, *, secret: NtfySecret | WebhookSecret | None = None, clear_confirm: bool = False,
    status: str = "", focus_dest: int = 0, focus_label: bool = False, focus_heading: bool = False,
) -> Response:
    """A completed phone mutation: the new #phone-body, the out-of-band password panel when one was issued, and
    (clear_confirm) the emptied confirm slot. If the phone-state read after the mutation fails the answer is still 200
    (never a 500: the one-time secret would be lost) with `HX-Reswap: none`, so #phone-body is untouched and only the
    out-of-band parts apply, plus the refresh-failed message in #phone-alert. The secret collapses the setup panel because
    its own panel already shows the setup link."""
    try:
        state = read_phone_state(email)
    except Exception as exc:
        log.error("phone state read failed step=%s class=%s", step, type(exc).__name__)
        out = fragment(_render("phone_read_failed", secret, clear_confirm))
        out.headers["HX-Reswap"] = "none"
        return out
    body = replace(
        phone_body(state, secret is not None), focus_dest=focus_dest, focus_label=focus_label, focus_heading=focus_heading
    )
    shown = _status_text(status) if status else ""
    return fragment(_render("phone_mutated", body, secret, clear_confirm, shown))


@_view
def notify_get() -> Response:
    """`GET /notify`: the #phone-body fragment, the setup panel expanded or, with `?setup=hidden`, collapsed (any other
    value is plain). The Hide/Show button carries autofocus because this swap replaced it."""
    email = _email()
    try:
        state = read_phone_state(email)
    except Exception as exc:
        log.error("phone state read failed step=notify class=%s", type(exc).__name__)
        return _phone_fail(500, PHONE_UNKNOWN_TEXT)
    body = replace(phone_body(state, request.args.get("setup") == "hidden"), focus_toggle=True)
    return fragment(_render("phone_body_content", body))


# ---- ntfy ------------------------------------------------------------------------------------------------------------


def _stored_ntfy_user(email: str, step: str) -> str | None:
    """The person's ntfy id, or None when they are not set up; a store failure is the `internal` reply."""
    try:
        return store().get_ntfy_user_id(email) or None
    except Exception as exc:
        raise _Done(_internal(step, exc)) from None


@_view
def ntfy_setup() -> Response:
    """Set the person up for phone push, or return the existing setup (no new password, so no panel).

    Provision runs inside one transaction under a per-person advisory lock: a concurrent first call waits, then sees the
    stored id and never provisions again (a second provision would issue a fresh password and invalidate the first). It
    holds one pooled connection for one bounded notifs call; the pool is 2 connections against a role limit of 3, so do
    not raise it. If provision succeeds but the local write (or the commit) then fails, the answer is 500 internal and the
    one-time password is lost (never logged or returned): tap Set up again (the repeat provision returns no password and
    writes the missing row), then Generate for a new password."""
    email = _email()
    notifier = _notifier()
    if notifier is None:
        return _unavailable("ntfy", None)
    user_id, password = "", ""
    try:
        with store().transaction() as tx:
            tx.lock_notifs_email(email)
            current = tx.get_ntfy_user_id(email)
            if current:
                user_id = current
            else:
                provisioned = notifier.provision(email)
                if not provisioned.user_id:
                    raise NotifsRetryable("notifs provision: no user id")
                tx.set_ntfy_user_id(email, provisioned.user_id)
                user_id, password = provisioned.user_id, provisioned.password
    except Exception as exc:
        if is_notifs_err(exc):
            return _unavailable("ntfy provision", exc)
        return _internal("ntfy provision store", exc)
    secret = NtfySecret(password=password, setup_url=setup_url(user_id)) if password else None
    return _phone_mutated(email, "ntfy", secret=secret)


@_view
def ntfy_reset_confirm() -> Response:
    """The confirm fragment for #confirm-slot, 409 before setup."""
    email = _email()
    if _stored_ntfy_user(email, "ntfy reset-confirm user") is None:
        return _phone_fail(409, NTFY_NOT_SET_UP_TEXT)
    return fragment(_render("ntfy_reset_confirm"))


@_view
def ntfy_reset() -> Response:
    """Issue a new password. Not serialised per person (setup is): the confirm step and the client-side aria-disabled guard
    prevent a double issue from one page; two tabs can still race, as in go-react."""
    email = _email()
    stored = _stored_ntfy_user(email, "ntfy reset user")
    if stored is None:
        return _phone_fail(409, NTFY_NOT_SET_UP_TEXT)
    notifier = _notifier()
    if notifier is None:
        return _unavailable("ntfy reset", None)
    try:
        res = notifier.reset_password(email)
    except Exception as exc:
        status = notifs_status(exc)
        if status == 404:
            return _phone_fail(409, NTFY_NOT_SET_UP_TEXT)
        if status == 429:
            return _phone_fail(429, RATE_LIMITED_TEXT)
        return _unavailable("ntfy reset", exc)
    if not res.password:
        # The old password is already invalid: never show the person a blank one.
        return _unavailable("ntfy reset", NotifsRetryable("notifs reset: empty password"))
    panel = NtfySecret(password=res.password, setup_url=setup_url(res.user_id or stored))
    return _phone_mutated(email, "ntfy reset", secret=panel, clear_confirm=True)


def _test_rate_limited(wait: float) -> Response:
    """The local test cooldown: 429 in #test-status with Retry-After (whole seconds, at least 1)."""
    return _test_fail(429, RATE_LIMITED_TEXT, {"Retry-After": str(retry_after_seconds(wait))})


@_view
def ntfy_test() -> Response:
    """Send a test notification. The not-set-up check (409) comes before the no-notifier check (500), so a person who is not
    set up gets the more specific 409 even with no notifier configured."""
    email = _email()
    # Preconditions come before the limiter so they never start the cooldown.
    if _stored_ntfy_user(email, "ntfy test user") is None:
        return _test_fail(409, NTFY_NOT_SET_UP_TEXT)
    notifier = _notifier()
    if notifier is None:
        return _unavailable("ntfy test", None)
    # The cooldown starts before the send and is deliberately kept when the send fails: a failing notifier is not hammered.
    allowed, wait = _limiter().allow(email + "|ntfy")
    if not allowed:
        return _test_rate_limited(wait)
    message = test_message(_test_title(), TEST_BODY, email, "ntfy", "ntfy-" + _email_digest(email), None, _now_ns())
    try:
        send_with_publisher(notifier, message)
    except Exception as exc:
        if is_notifs_msg(exc, MSG_NO_DEST_MATCHED):
            return _test_fail(409, NTFY_NOT_SET_UP_TEXT)
        if notifs_status(exc) == 429:
            return _test_fail(429, RATE_LIMITED_TEXT)
        return _unavailable("ntfy test", exc)
    return fragment(_render("test_status_oob", _status_text(TEST_SENT_PHONE_TEXT)))


# ---- destinations ----------------------------------------------------------------------------------------------------


def _path_id(raw: str) -> int | None:
    if _ID_SYNTAX.fullmatch(raw) is None:
        return None
    digits = raw.lstrip("+-").lstrip("0")
    if len(digits) > 19:  # longer than int64 max (and int() refuses very long digit strings); zero padding is fine
        return None
    n = int(raw)
    return n if 1 <= n <= _INT64_MAX else None


def _dest_not_found(dest_id: int, has_id: bool) -> Response:
    """404 for a destination that is missing, foreign or gone: the message in #phone-alert, the out-of-band delete of its
    row (only for a numeric id; a no-op when the row is not on the page) and the focus marker."""
    return fragment_error(404, "#phone-alert", _render("dest_gone_fragment", DEST_NOT_FOUND_TEXT, dest_id, has_id))


def _own_destination(raw_id: str) -> tuple[str, Destination]:
    """The start of every route that names a destination: the identity, the numeric id and the row scoped to the caller's
    email. Anything missing, non-numeric or another person's is 404."""
    email = _email()
    dest_id = _path_id(raw_id)
    if dest_id is None:
        raise _Done(_dest_not_found(0, False))
    try:
        row = store().get_own_destination(dest_id, email)
    except Exception as exc:
        raise _Done(_internal("get destination", exc)) from None
    if row is None:
        raise _Done(_dest_not_found(dest_id, True))
    return email, row


def _destination_errors(kind: str, label: str, raw_url: str) -> tuple[str, str]:
    """Check the label and the address independently, so both field errors can show at once. An unknown kind is an address
    error (fail closed)."""
    probe, label_err, url_err = kind, "", ""
    if kind not in ("discord", "webhook"):
        probe, url_err = "webhook", DEST_URL_INVALID_TEXT
    try:
        valid_destination(probe, label, _GOOD_URL[probe])
    except Exception:
        label_err = DEST_LABEL_ERR_TEXT
    if not url_err:
        try:
            valid_destination(probe, "x", raw_url)
        except Exception:
            url_err = DEST_URL_INVALID_TEXT
    return label_err, url_err


def _dest_field_errors(kind: str, label: str, raw_url: str, label_err: str, url_err: str) -> Response:
    """A destination field-error 422: only out-of-band elements, so the alert region stays empty."""
    return fragment_error(422, "#phone-alert", _render("dest_field_error_fragment", label, raw_url, kind, label_err, url_err))


def _create_failed(kind: str, label: str, raw_url: str, exc: Exception) -> Response:
    """A delivery-api 400 is the person's address (public-address rule or not, a field error); anything else is
    notify_unavailable."""
    if isinstance(exc, NotifsError) and exc.status == 400:
        text = DEST_URL_NOT_PUBLIC_TEXT if "must resolve to public addresses" in exc.message else DEST_URL_INVALID_TEXT
        return _dest_field_errors(kind, label, raw_url, "", text)
    return _unavailable("create destination", exc)


class _TooManyDestinations(Exception):
    """The in-transaction signal that the cap was reached (answered 409, nothing created)."""


@_view
def destination_create() -> Response:
    """Add a Discord or webhook destination.

    The count check, the remote create and the insert run in one transaction under the per-person advisory lock, so
    concurrent adds cannot pass the cap together. If the remote destination was created but the local insert or the commit
    fails, the remote one is deleted again (best effort). Known limits: the transaction holds one pooled connection across
    the remote create (keep the small pool and the notifs timeout in mind); an ambiguous remote create (a timeout after
    delivery-api stored it) leaves no id to clean up, and a commit that errors after committing makes the cleanup delete the
    remote copy of a stored row (Check then reports it gone and removes the row). A webhook's signing secret is generated
    here, sent to delivery-api and shown once in the response; it is never stored or logged, and neither is any address."""
    email = _email()
    kind = request.form.get("kind", "")
    raw_label = request.form.get("label", "")
    raw_url = request.form.get("url", "")
    label_err, url_err = _destination_errors(kind, raw_label, raw_url)
    if label_err or url_err:
        return _dest_field_errors(kind, raw_label, raw_url, label_err, url_err)
    try:
        label = valid_destination(kind, raw_label, raw_url)
    except Exception:  # unreachable after _destination_errors; fail closed anyway
        return _dest_field_errors(kind, raw_label, raw_url, "", DEST_URL_INVALID_TEXT)
    notifier = _notifier()
    if notifier is None:
        return _unavailable("create destination", None)

    signing_secret = ""
    if kind == "discord":
        secrets_in = {"webhook_url": raw_url}
    else:
        signing_secret = base64.urlsafe_b64encode(secrets.token_bytes(SIGNING_SECRET_LEN)).rstrip(b"=").decode()
        secrets_in = {"url": raw_url, "signing_secret": signing_secret}
    dest_in = PersonalDestinationInput(label=label, type=kind, secrets=secrets_in)

    notifs_id = 0
    create_err: Exception | None = None
    row: Destination | None = None
    try:
        with store().transaction() as tx:
            tx.lock_notifs_email(email)
            if tx.count_destinations(email) >= MAX_DESTINATIONS:
                raise _TooManyDestinations
            try:
                notifs_id = notifier.create_personal_destination(email, dest_in)
            except Exception as exc:
                create_err = exc
                raise
            row = tx.insert_destination(email, notifs_id, kind, label, destination_hint(raw_url))
    except _TooManyDestinations:
        return _phone_fail(409, DEST_LIMIT_TEXT)
    except Exception as exc:
        if create_err is not None:
            return _create_failed(kind, raw_label, raw_url, create_err)
        if notifs_id:
            # The remote destination exists but was not stored: remove it so it is not orphaned.
            try:
                notifier.delete_personal_destination(email, notifs_id)
            except Exception as cleanup_exc:
                # notifs_id is not a secret: it is what an operator needs to delete the orphan by hand.
                log.warning(
                    "notify cleanup failed step=delete orphan destination notifs_id=%d status=%d",
                    notifs_id, notifs_status(cleanup_exc),
                )
        return _internal("store destination", exc)
    if row is None:  # unreachable: the transaction either set the row or raised
        return _internal("store destination", RuntimeError("no row"))
    if signing_secret:
        return _phone_mutated(
            email, "create destination", status=DEST_ADDED_TEXT, secret=WebhookSecret(label=row.label, secret=signing_secret)
        )
    # A Discord create has no secret panel, so the label input takes focus (a webhook's only target is the secret heading).
    return _phone_mutated(email, "create destination", status=DEST_ADDED_TEXT, focus_label=True)


@_view
def destination_remove_confirm(dest_id: str) -> Response:
    _email_owner, row = _own_destination(dest_id)
    return fragment(_render("dest_remove_confirm", row.id, row.label))


@_view
def destination_check(dest_id: str) -> Response:
    """Re-check a stale destination: a deliverable one is un-staled. Only a stale row asks the notifier; a non-stale row
    answers unchanged with no remote call. It never answers 409 (go-react semantics): cleared, still stale and gone are
    all 200."""
    email, row = _own_destination(dest_id)
    step = "check destination"
    if not row.stale:
        return _phone_mutated(email, step, status=DEST_ALREADY_WORKING_TEXT, focus_dest=row.id)
    notifier = _notifier()
    if notifier is None:
        return _unavailable(step, None)
    try:
        found = notifier.lookup_personal_destinations(email, [row.notifs_id])
    except Exception as exc:
        return _unavailable(step, exc)
    state = found.get(row.notifs_id, DestinationState.UNDELIVERABLE)
    if state == DestinationState.GONE:
        # Deleted in notifications: drop the local row. Nothing is called on notifs.
        try:
            removed = store().delete_own_destination(row.id, email)
        except Exception as exc:
            return _internal("delete gone destination", exc)
        if removed == 0:  # deleted concurrently
            return _dest_not_found(row.id, True)
        return _phone_mutated(email, step, status=DEST_REMOVED_TEXT, focus_heading=True)
    if state == DestinationState.DELIVERABLE:
        try:
            cleared = store().set_own_destination_stale(False, row.id, email)
        except Exception as exc:
            return _internal("clear stale", exc)
        if cleared == 0:  # deleted concurrently
            return _dest_not_found(row.id, True)
        return _phone_mutated(email, step, status=DEST_WORKING_TEXT, focus_dest=row.id)
    # Undeliverable (and anything unforeseen, fail closed): the row stays stale and the answer is still 200.
    return _phone_mutated(email, step, status=DEST_STILL_STALE_TEXT, focus_dest=row.id)


@_view
def destination_remove(dest_id: str) -> Response:
    """Remove the remote destination first and then the local row. A failed remote delete answers 500 notify_unavailable and
    keeps the row so the person can retry; a remote 404 counts as already gone, so if the local delete then fails (500) the
    retry succeeds. destinations.notifs_id has no foreign key and no UNIQUE on purpose: the remote id is owned by
    delivery-api."""
    email, row = _own_destination(dest_id)
    notifier = _notifier()
    if notifier is None:
        return _unavailable("delete destination", None)
    try:
        notifier.delete_personal_destination(email, row.notifs_id)
    except Exception as exc:
        if notifs_status(exc) != 404:
            return _unavailable("delete destination", exc)
    try:
        store().delete_own_destination(row.id, email)
    except Exception as exc:
        return _internal("delete destination row", exc)
    return _phone_mutated(email, "delete destination", clear_confirm=True, focus_heading=True)


def _dest_stale(row: Destination) -> Response:
    """409 destination_stale: the message in #test-status and the out-of-band stale rendering of that one row (Check again
    carries data-focus)."""
    return fragment_error(
        409, "#test-status",
        _render("dest_stale_fragment", _status_text(DEST_STALE_TEXT), destination_view(row, stale=True)),
    )


def _stale_after_rejected_test(email: str, row: Destination) -> Response:
    """Mark the destination stale only when the lookup confirms it is not deliverable."""
    try:
        found = _notifier().lookup_personal_destinations(email, [row.notifs_id])
    except Exception as exc:
        return _unavailable("destination test lookup", exc)
    state = found.get(row.notifs_id, DestinationState.UNDELIVERABLE)
    if state == DestinationState.DELIVERABLE:
        return _unavailable("destination test", RuntimeError("rejected but deliverable"))
    if state == DestinationState.GONE:
        # Deleted in notifications: drop the local row; the page deletes the row on the 404.
        try:
            store().delete_own_destination(row.id, email)
        except Exception as exc:
            return _internal("delete gone destination", exc)
        return _dest_not_found(row.id, True)
    try:
        marked = store().set_own_destination_stale(True, row.id, email)
    except Exception as exc:
        return _internal("stale destination", exc)
    if marked == 0:  # deleted concurrently
        return _dest_not_found(row.id, True)
    return _dest_stale(row)


@_view
def destination_test(dest_id: str) -> Response:
    email, row = _own_destination(dest_id)
    # Preconditions come before the limiter so they never start the cooldown.
    if row.stale:
        return _dest_stale(row)
    notifier = _notifier()
    if notifier is None:
        return _unavailable("destination test", None)
    target = f"dst-{row.id}"
    allowed, wait = _limiter().allow(email + "|" + target)
    if not allowed:
        return _test_rate_limited(wait)
    message = test_message(
        _test_title(), TEST_BODY, email, "personal", f"{target}-{_email_digest(email)}", [row.notifs_id], _now_ns()
    )
    try:
        notifier.send(message)
    except Exception as exc:
        if is_notifs_msg(exc, MSG_NO_PERSONAL_DST):
            return _stale_after_rejected_test(email, row)
        if notifs_status(exc) == 429:
            return _test_fail(429, RATE_LIMITED_TEXT)
        # Any other 422 and every 409 land here: a delivery-api config problem must not stale a good destination.
        return _unavailable("destination test", exc)
    return fragment(_render("test_status_oob", _status_text(dest_test_sent_text(row.label))))


_VIEWS: dict[str, Callable[..., Response]] = {
    "notify": notify_get,
    "notify_ntfy": ntfy_setup,
    "notify_ntfy_reset_confirm": ntfy_reset_confirm,
    "notify_ntfy_reset": ntfy_reset,
    "notify_ntfy_test": ntfy_test,
    "notify_destinations": destination_create,
    "notify_destination_remove_confirm": destination_remove_confirm,
    "notify_destination_check": destination_check,
    "notify_destination_test": destination_test,
    "notify_destination_remove": destination_remove,
}


def register(app: Flask) -> None:
    """Register the routes and their method-table entries when the declared app has `notifs` on; otherwise nothing (fail
    closed: the paths are unknown, so 401 without identity and 404 with it)."""
    app_deps = app.extensions["deps"]
    if not app_deps.declared_app.notifs:
        return
    app.extensions["test_limiter"] = TestLimiter(TEST_COOLDOWN_S, clock=lambda: app_deps.clock())
    for endpoint, (rule, methods) in NOTIFY_ROUTES.items():
        app.add_url_rule(rule, endpoint=endpoint, view_func=_VIEWS[endpoint], methods=list(methods), provide_automatic_options=False)
        app.extensions["method_table"][endpoint] = NOTIFY_METHODS[endpoint]
