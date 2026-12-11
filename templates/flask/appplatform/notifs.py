"""Client for 4irl-notifs delivery-api (port of notifs.go).

`NotifsClient` talks to delivery-api as one app. It holds no credentials: every call re-reads the four `notifs-*` files,
so a rotated key is picked up without a restart and construction never needs the files. Redirects are never followed
(the credentials would go with them) and a call is bounded by a 10 second timeout (per httpx phase, plus a 10 second
deadline checked while the body streams in).

Errors carry no request value: not the key, the Access pair, an email, a URL or a body. A transport failure is classified
(`timeout` or `network`) and its own text, which names the URL, is dropped. Calls are blocking; an async adapter must run
them in a threadpool.
"""

import dataclasses
import enum
import json
import logging
import re
import ssl
import time
import urllib.parse
from pathlib import Path
from typing import Any

import httpx

# Where deploy.sh mounts the app's secrets; the notifs-* files appear there once the key has been delivered.
NOTIFS_SECRETS_DIR = "/run/platform/secrets"

_KEY_FILE = "notifs-key"
_CLIENT_ID_FILE = "notifs-access-client-id"
_CLIENT_SECRET_FILE = "notifs-access-client-secret"
_BASE_URL_FILE = "notifs-base-url"

NOTIFS_TIMEOUT = 10.0  # seconds, bounding a whole call
_MAX_BODY_BYTES = 1 << 20
_MAX_ERROR_TEXT = 200

# The registrar prefix: an app's notifs app_id is this plus its app.yaml `notifs_id`. The shell twin is
# platform/lib/notifs-app-id.sh; both read testdata/notifs-app-ids.txt.
NOTIFS_APP_ID_PREFIX = "apps_"

_STEM_RE = re.compile(r"[a-z0-9][a-z0-9_]{0,57}")
_APP_ID_RE = re.compile(r"[a-z0-9][a-z0-9_]{0,62}")

_log = logging.getLogger("appplatform.notifs")


class NotifsUnconfigured(Exception):
    """A notifs-* file is missing or empty (the key has not been delivered yet). No request was made."""


class NotifsRetryable(Exception):
    """A network failure, a timeout or a 5xx answer; the same call may succeed later."""


class NotifsError(Exception):
    """A non-success answer from delivery-api (or Cloudflare Access in front of it). `message` is delivery-api's error
    text (never a request value). Callers classify 401, 403 and 429 by `status`."""

    def __init__(self, status: int, message: str):
        self.status = status
        self.message = message
        super().__init__(f"notifs: status {status}: {message}")


class NotifsServerError(NotifsError, NotifsRetryable):
    """A 5xx answer: a NotifsError (it has the status) that is also NotifsRetryable."""


def notifs_app_id(stem: str) -> str:
    """Map an app's `notifs_id` stem (from app.yaml, never its name) to its 4irl-notifs app_id (`birthdays` ->
    `apps_birthdays`). A stem the registry would refuse, including an empty one, raises ValueError: there is no
    fallback to the app name."""
    if _STEM_RE.fullmatch(stem) is None:
        raise ValueError("platform: invalid notifs_id for notifs")
    app_id = NOTIFS_APP_ID_PREFIX + stem
    if _APP_ID_RE.fullmatch(app_id) is None:
        raise ValueError("platform: invalid notifs_id for notifs")
    return app_id


@dataclasses.dataclass(frozen=True)
class Message:
    """One notification. `via` is "ntfy", "personal" or "both" and decides which of the recipient's destinations
    receive it; `personal_destination_ids` lists the personal destinations to use."""

    channel: str
    idempotency_key: str
    recipient: str
    via: str = ""
    personal_destination_ids: list[int] | None = None
    title: str = ""
    body: str = ""


@dataclasses.dataclass(frozen=True)
class Result:
    """delivery-api's acceptance of a Message. `duplicate` is true when the idempotency key was already used."""

    status: int
    message_id: str = ""
    duplicate: bool = False


@dataclasses.dataclass(frozen=True)
class Provisioned:
    """The answer to provision. `password` is set only when this call generated one (a person's first provision):
    show it once and never store or log it. The subscriber token is deliberately not exposed."""

    user_id: str
    person_hash: str
    password: str = dataclasses.field(default="", repr=False)


@dataclasses.dataclass(frozen=True)
class PasswordReset:
    """The answer to reset_password; `password` is shown once and never stored or logged."""

    user_id: str
    password: str = dataclasses.field(default="", repr=False)


@dataclasses.dataclass(frozen=True)
class PersonalDestinationInput:
    """What an app registers for one person: a Discord or webhook destination."""

    label: str = ""
    type: str = ""
    config: dict[str, str] | None = None
    secrets: dict[str, str] | None = dataclasses.field(default=None, repr=False)


class DestinationState(enum.IntEnum):
    """What a successful lookup says about one stored destination. The zero value is UNDELIVERABLE so an unset state
    never deletes a row and never counts as deliverable (fail closed)."""

    UNDELIVERABLE = 0  # exists in notifs but is disabled or not opted in
    DELIVERABLE = 1  # present, enabled and opted in
    GONE = 2  # the successful lookup does not list the id, so it was deleted in notifs


@dataclasses.dataclass(frozen=True)
class LookedUpDestination:
    id: int
    enabled: bool
    opted_in: bool


def deliverable(found: list[LookedUpDestination], ids: list[int]) -> dict[int, DestinationState]:
    """Classify each requested id: absent is GONE, present with enabled and opted_in both true is DELIVERABLE, present
    otherwise is UNDELIVERABLE. Ids the caller did not ask about are ignored."""
    by_id = {f.id: f for f in found}
    out: dict[int, DestinationState] = {}
    for i in ids:
        f = by_id.get(i)
        if f is None:
            out[i] = DestinationState.GONE
        elif f.enabled and f.opted_in:
            out[i] = DestinationState.DELIVERABLE
        else:
            out[i] = DestinationState.UNDELIVERABLE
    return out


@dataclasses.dataclass(frozen=True)
class _Config:
    key: str = dataclasses.field(repr=False)
    client_id: str = dataclasses.field(repr=False)
    client_secret: str = dataclasses.field(repr=False)
    base_url: str


def _error_text(data: bytes) -> str:
    """delivery-api's `{"error": "..."}` text, capped; empty when the body is anything else."""
    try:
        obj = json.loads(data)
    except (ValueError, RecursionError):
        return ""
    if not isinstance(obj, dict) or not isinstance(obj.get("error"), str):
        return ""
    raw = obj["error"].encode("utf-8")
    if len(raw) > _MAX_ERROR_TEXT:
        return raw[:_MAX_ERROR_TEXT].decode("utf-8", errors="ignore")
    return obj["error"]


class _Unreadable(Exception):
    pass


def _loads_object(data: bytes) -> dict[str, Any]:
    try:
        obj = json.loads(data)
    except (ValueError, RecursionError):
        raise _Unreadable from None
    if not isinstance(obj, dict):
        raise _Unreadable
    return obj


def _str_field(obj: dict[str, Any], key: str) -> str:
    v = obj.get(key)
    if v is None:
        return ""
    if not isinstance(v, str):
        raise _Unreadable
    return v


def _bool_field(obj: dict[str, Any], key: str) -> bool:
    v = obj.get(key)
    if v is None:
        return False
    if not isinstance(v, bool):
        raise _Unreadable
    return v


def _int_field(obj: dict[str, Any], key: str) -> int:
    v = obj.get(key)
    if v is None:
        return 0
    if isinstance(v, bool) or not isinstance(v, int):
        raise _Unreadable
    return v


def _obj_field(obj: dict[str, Any], key: str) -> dict[str, Any]:
    v = obj.get(key)
    if v is None:
        return {}
    if not isinstance(v, dict):
        raise _Unreadable
    return v


class NotifsClient:
    """Talks to 4irl-notifs delivery-api as one app. `app_name` is the app's registry name; every log line of the client
    carries it beside the notifs_app_id, so a line can be traced to an app by either ("-" is logged when empty).

    `transport` replaces the network (tests pass an `httpx.MockTransport`); the client is always built with
    `follow_redirects=False`, a 10 second timeout and the system trust store (honouring `SSL_CERT_FILE`).
    """

    def __init__(
        self,
        secrets_dir: str,
        app_id: str,
        *,
        app_name: str = "",
        transport: httpx.BaseTransport | None = None,
    ):
        self._dir = Path(secrets_dir)
        self._app_id = app_id
        self._app_name = app_name or "-"
        self._http = httpx.Client(
            verify=ssl.create_default_context(),
            follow_redirects=False,
            timeout=NOTIFS_TIMEOUT,
            transport=transport,
        )

    def close(self) -> None:
        self._http.close()

    def _config(self) -> _Config:
        """Read the four files now. Any missing or empty file, or a base URL that is not an absolute http(s) URL, is
        NotifsUnconfigured."""

        def read(name: str) -> str:
            try:
                v = (self._dir / name).read_text(encoding="utf-8").strip()
            except (OSError, ValueError):
                raise NotifsUnconfigured("platform: notifs is not configured") from None
            if not v:
                raise NotifsUnconfigured("platform: notifs is not configured")
            return v

        key = read(_KEY_FILE)
        client_id = read(_CLIENT_ID_FILE)
        client_secret = read(_CLIENT_SECRET_FILE)
        base_url = read(_BASE_URL_FILE)
        try:
            u = urllib.parse.urlsplit(base_url)
            host = u.hostname
        except ValueError:
            raise NotifsUnconfigured("platform: notifs is not configured") from None
        if not host or u.scheme not in ("https", "http"):
            raise NotifsUnconfigured("platform: notifs is not configured")
        return _Config(key, client_id, client_secret, base_url.rstrip("/"))

    def configured(self) -> None:
        """Read the notifs-* files like a call would, with no network, and raise NotifsUnconfigured when any is
        missing. A reminder scan calls it first so a missing key is one failed run, not one failed job per reminder."""
        self._config()

    def _do(self, op: str, method: str, path: str, body: Any = None) -> tuple[bytes, int]:
        """Send one request. `body` is JSON-encoded (None sends none). A 2xx answer returns (body, status); anything
        else raises an error that carries no request value."""
        started = time.monotonic()

        def fail(status: int, cls: str) -> None:
            _log.warning(
                "notifs call failed app=%s notifs_app_id=%s op=%s status=%d class=%s duration_ms=%d",
                self._app_name,
                self._app_id,
                op,
                status,
                cls,
                int((time.monotonic() - started) * 1000),
            )

        try:
            cfg = self._config()
        except NotifsUnconfigured:
            fail(0, "unconfigured")
            raise
        if _APP_ID_RE.fullmatch(self._app_id) is None:
            fail(0, "bad_app_id")
            raise ValueError("platform: notifs: invalid app id")
        headers = {
            "CF-Access-Client-Id": cfg.client_id,
            "CF-Access-Client-Secret": cfg.client_secret,
            "Authorization": "Bearer " + cfg.key,
            "Accept": "application/json",
        }
        content: bytes | None = None
        if body is not None:
            try:
                content = json.dumps(body, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
            except (UnicodeError, TypeError, ValueError):
                fail(0, "encode")
                raise ValueError(f"platform: notifs {op}: cannot encode request") from None
            headers["Content-Type"] = "application/json"
        read_failure = ""
        try:
            with self._http.stream(method, cfg.base_url + "/v1" + path, headers=headers, content=content) as resp:
                status = resp.status_code
                data = bytearray()
                try:
                    for chunk in resp.iter_bytes():
                        data.extend(chunk)
                        if len(data) >= _MAX_BODY_BYTES:
                            del data[_MAX_BODY_BYTES:]
                            break
                        # httpx timeouts are per phase; this makes NOTIFS_TIMEOUT a deadline for the whole call.
                        if time.monotonic() - started > NOTIFS_TIMEOUT:
                            raise httpx.ReadTimeout("deadline")
                except httpx.HTTPError as exc:
                    read_failure = "timeout" if isinstance(exc, httpx.TimeoutException) else "read"
        except (httpx.InvalidURL, UnicodeError):
            # A non-ASCII character in a notifs-* file makes the header or URL unencodable; its text would echo it.
            fail(0, "request")
            raise ValueError(f"platform: notifs {op}: cannot build request") from None
        except (httpx.HTTPError, OSError) as exc:
            # The transport error text names the URL, so it is classified and dropped.
            cls = "timeout" if isinstance(exc, httpx.TimeoutException) else "network"
            fail(0, cls)
            raise NotifsRetryable(f"notifs {op}: {cls}") from None

        if 200 <= status < 300:
            if read_failure:
                fail(status, read_failure)
                if read_failure == "timeout":
                    raise NotifsRetryable(f"notifs {op}: timeout")
                raise NotifsRetryable(f"notifs {op}: unreadable response")
            _log.info(
                "notifs call app=%s notifs_app_id=%s op=%s status=%d duration_ms=%d",
                self._app_name,
                self._app_id,
                op,
                status,
                int((time.monotonic() - started) * 1000),
            )
            return bytes(data), status
        fail(status, "status")
        text = _error_text(bytes(data))
        if status >= 500:
            raise NotifsServerError(status, text)
        raise NotifsError(status, text)

    def _app_path(self, suffix: str) -> str:
        return "/apps/" + urllib.parse.quote(self._app_id, safe="") + suffix

    def send(self, m: Message) -> Result:
        """Submit one message (`POST /v1/messages`). A retry with the same idempotency key is safe: delivery-api answers
        duplicate and sends nothing twice. It does not wait for delivery: `Result.status` is the 202 acceptance."""
        to: dict[str, Any] = {"recipient": m.recipient}
        if m.via:
            to["via"] = m.via
        if m.personal_destination_ids is not None:
            to["personal_destination_ids"] = list(m.personal_destination_ids)
        data, status = self._do(
            "send",
            "POST",
            "/messages",
            {
                "app_id": self._app_id,
                "channel": m.channel,
                "idempotency_key": m.idempotency_key,
                "to": to,
                "payload": {},
                "display": {"title": m.title, "body": m.body},
            },
        )
        # The message was accepted; an unreadable body must not turn that into a failure (a retry would only be a
        # duplicate), so a decode error leaves the optional fields empty.
        message_id, duplicate = "", False
        try:
            obj = _loads_object(data)
            message_id = _str_field(_obj_field(obj, "message"), "message_id")
            duplicate = _bool_field(obj, "duplicate")
        except _Unreadable:
            pass  # the optional fields stay empty
        return Result(status=status, message_id=message_id, duplicate=duplicate)

    def provision(self, email: str) -> Provisioned:
        """Register the person for ntfy push in this app (`POST /v1/apps/{app_id}/provision`). Only call it for an email
        the person verified."""
        data, _ = self._do("provision", "POST", self._app_path("/provision"), {"email": email})
        try:
            obj = _loads_object(data)
            return Provisioned(
                user_id=_str_field(obj, "user_id"),
                person_hash=_str_field(obj, "person_hash"),
                password=_str_field(obj, "password"),
            )
        except _Unreadable:
            raise NotifsRetryable("notifs provision: unreadable response") from None

    def reset_password(self, email: str) -> PasswordReset:
        """Generate a new ntfy password for a provisioned person (`POST .../reset-password`). A 404 `user does not
        exist` and a 429 arrive as NotifsError."""
        data, _ = self._do("reset_password", "POST", self._app_path("/reset-password"), {"email": email})
        try:
            obj = _loads_object(data)
            return PasswordReset(user_id=_str_field(obj, "user_id"), password=_str_field(obj, "password"))
        except _Unreadable:
            raise NotifsRetryable("notifs reset_password: unreadable response") from None

    def create_personal_destination(self, email: str, dest: PersonalDestinationInput) -> int:
        """Register a Discord or webhook destination for the person, already opted in to this app (`POST
        .../personal-destinations`), and return its id."""
        data, _ = self._do(
            "create_personal_destination",
            "POST",
            self._app_path("/personal-destinations"),
            {
                "email": email,
                "label": dest.label,
                "type": dest.type,
                "config": dest.config if dest.config is not None else {},
                "secrets": dest.secrets if dest.secrets is not None else {},
                "opt_in": True,
            },
        )
        try:
            dest_id = _int_field(_obj_field(_loads_object(data), "personal_destination"), "id")
        except _Unreadable:
            raise NotifsRetryable("notifs create_personal_destination: unreadable response") from None
        if dest_id == 0:
            raise NotifsRetryable("notifs create_personal_destination: response has no id")
        return dest_id

    def delete_personal_destination(self, email: str, dest_id: int) -> None:
        """Remove one (`DELETE .../personal-destinations/{id}`). The person goes in the JSON body: an empty DELETE body
        is a 400 `invalid JSON body`. A 404 arrives as NotifsError (already gone)."""
        self._do(
            "delete_personal_destination",
            "DELETE",
            self._app_path(f"/personal-destinations/{int(dest_id)}"),
            {"email": email},
        )

    def lookup_personal_destinations(self, email: str, ids: list[int]) -> dict[int, DestinationState]:
        """Ask delivery-api for all of the person's personal destinations (`POST .../personal-destinations/lookup`,
        which takes only the person) and report a DestinationState for each of `ids`. Other destinations in the answer
        are ignored. With no ids it returns an empty dict without a request; on any error it raises, never returning
        a dict of GONE."""
        if not ids:
            return {}
        data, _ = self._do(
            "lookup_personal_destinations",
            "POST",
            self._app_path("/personal-destinations/lookup"),
            {"email": email},
        )
        try:
            obj = _loads_object(data)
            raw = obj.get("personal_destinations")
            if raw is None:
                raw = []
            if not isinstance(raw, list):
                raise _Unreadable
            found: list[LookedUpDestination] = []
            for item in raw:
                if not isinstance(item, dict):
                    raise _Unreadable
                found.append(
                    LookedUpDestination(
                        id=_int_field(item, "id"),
                        enabled=_bool_field(item, "enabled"),
                        opted_in=_bool_field(item, "opted_in"),
                    )
                )
        except _Unreadable:
            raise NotifsRetryable("notifs lookup_personal_destinations: unreadable response") from None
        return deliverable(found, ids)

    def ensure_publisher(self) -> None:
        """Mint this app's ntfy publisher (`POST .../ntfy-publisher` with `{}`), which `to.recipient` sends need once.
        The token is never returned. A 404 `app has no approved binding`, 409 and 429 arrive as NotifsError."""
        self._do("ensure_publisher", "POST", self._app_path("/ntfy-publisher"), {})
