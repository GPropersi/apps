"""The pieces of the phone-notifications settings flow that sit above the client (port of notifs_flow.go)."""

import threading
import time
import urllib.parse
from collections.abc import Callable
from typing import Protocol

from appplatform.notifs import (
    DestinationState,
    Message,
    NotifsError,
    NotifsRetryable,
    NotifsUnconfigured,
    PasswordReset,
    PersonalDestinationInput,
    Provisioned,
    Result,
)

# Messages delivery-api puts in a 422 answer that the callers branch on.
MSG_NO_PUBLISHER = "app has no ntfy publisher"
MSG_NO_PERSONAL_DST = "personal destination not available for recipient"
MSG_NO_DEST_MATCHED = "no destination matched"

_SETUP_BASE = "https://notifs-setup.4irl.app/"


class Notifier(Protocol):
    """The part of the 4irl-notifs client the notification settings routes use; `NotifsClient` satisfies it and tests
    fake it."""

    def provision(self, email: str) -> Provisioned: ...

    def reset_password(self, email: str) -> PasswordReset: ...

    def create_personal_destination(self, email: str, dest: PersonalDestinationInput) -> int: ...

    def delete_personal_destination(self, email: str, dest_id: int) -> None: ...

    def lookup_personal_destinations(self, email: str, ids: list[int]) -> dict[int, DestinationState]: ...

    def send(self, m: Message) -> Result: ...

    def ensure_publisher(self) -> None: ...


def notifs_setup_url(app_id: str, user_id: str, name: str) -> str:
    """The link to the phone-setup page for one person of one app; `name` is the display name it shows."""
    q = urllib.parse.quote_plus
    return f"{_SETUP_BASE}?app={q(app_id, safe='')}&user={q(user_id, safe='')}&name={q(name, safe='')}"


def _chain(err: BaseException | None):
    """`err` and what it was explicitly raised from (`raise X from Y`), each once. The implicit `__context__` is not
    followed, like Go's `%w`: a database error raised inside an `except NotifsError` is not a notifs error."""
    seen: set[int] = set()
    while err is not None and id(err) not in seen:
        seen.add(id(err))
        yield err
        err = err.__cause__


def notifs_status(err: BaseException | None) -> int:
    """The HTTP status of a NotifsError in err's chain, or 0."""
    for e in _chain(err):
        if isinstance(e, NotifsError):
            return e.status
    return 0


def is_notifs_err(err: BaseException | None) -> bool:
    """Whether err came from the notifs client (as opposed to the database)."""
    return any(isinstance(e, NotifsError | NotifsUnconfigured | NotifsRetryable) for e in _chain(err))


def is_notifs_msg(err: BaseException | None, msg: str) -> bool:
    """Whether err is a 422 whose message contains `msg`."""
    for e in _chain(err):
        if isinstance(e, NotifsError):
            return e.status == 422 and msg in e.message
    return False


class TestLimiter:
    """The test-send limiter: lookup and record are one locked step, so concurrent requests on one key cannot both
    pass. It is in-process (reset by a restart, not shared across replicas), accepted for an anti-spam guard."""

    __test__ = False  # not a pytest class

    def __init__(self, cooldown_s: float, clock: Callable[[], float] = time.monotonic):
        self._cooldown = cooldown_s
        self._clock = clock
        self._lock = threading.Lock()
        self._seen: dict[str, float] = {}

    def allow(self, key: str) -> tuple[bool, float]:
        """Record `key` and return (True, 0), or, when `key` was recorded less than the cooldown ago, (False, seconds
        until it may be used again). The key is recorded before the send, so a failed send still counts."""
        now = self._clock()
        with self._lock:
            for k in [k for k, started in self._seen.items() if now >= started + self._cooldown]:
                del self._seen[k]
            started = self._seen.get(key)
            if started is not None:
                return False, started + self._cooldown - now
            self._seen[key] = now
            return True, 0.0

    def tracked_keys(self) -> int:
        with self._lock:
            return len(self._seen)


def test_message(
    title: str,
    body: str,
    recipient: str,
    via: str,
    key: str,
    personal_ids: list[int] | None = None,
    now_ns: int | None = None,
) -> Message:
    """The one-off message a test route sends. `key` distinguishes the target (never a raw email); the idempotency key
    is unique per click because a fixed key would dedupe."""
    if now_ns is None:
        now_ns = time.time_ns()
    return Message(
        channel="all",
        idempotency_key=f"test-{key}-{now_ns}",
        recipient=recipient,
        via=via,
        personal_destination_ids=personal_ids,
        title=title,
        body=body,
    )


test_message.__test__ = False  # not a pytest function


def send_with_publisher(n: Notifier, m: Message) -> Result:
    """Send `m`; when the app has no ntfy publisher yet, mint one with `ensure_publisher` and resend once with the same
    key. A failed mint is raised as is (a 429 stays a NotifsError); a second missing publisher is raised as is, never
    looped."""
    try:
        return n.send(m)
    except Exception as err:
        if not is_notifs_msg(err, MSG_NO_PUBLISHER):
            raise
    n.ensure_publisher()
    return n.send(m)
