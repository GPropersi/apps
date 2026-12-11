"""`GET /members?q=` (go-htmx `members.go`): datalist options for the members whose email starts with `q`."""

import logging

from flask import Flask, Response, current_app, request

from appplatform.limiter import WindowLimiter, retry_after_seconds
from app.helpers import GO_SPACE, member_viewer, plain, store
from app.responses import fragment, write_fragment
from app.views import render_macro

log = logging.getLogger("app.members")

MAX_SUGGESTIONS = 8
QUERY_MIN = 2
QUERY_MAX = 64
SEARCH_LIMIT = 60  # per viewer per minute
SEARCH_WINDOW_S = 60.0


def normalize_member_prefix(q: str) -> tuple[str, bool]:
    """Trim and lower-case `q`. Not valid when shorter than 2 or longer than 64 bytes, or when any byte is outside
    printable ASCII 0x21-0x7e (checked on the raw bytes before lower-casing, so no non-ASCII character folds into ASCII)."""
    raw = q.strip(GO_SPACE).encode("utf-8")
    if not QUERY_MIN <= len(raw) <= QUERY_MAX or any(b < 0x21 or b > 0x7E for b in raw):
        return "", False
    return raw.decode("ascii").lower(), True


def prefix_upper(prefix: str) -> str:
    """The exclusive upper bound of the prefix range: the prefix with its last byte incremented (never overflows,
    the prefix is printable ASCII)."""
    return prefix[:-1] + chr(ord(prefix[-1]) + 1)


def search_members() -> Response:
    """It has no alert region, so its 429 and 500 are empty fragments without HX-Retarget: an app that adds a picker
    handles them."""
    viewer = member_viewer()
    if not viewer:
        return plain(401, "unauthenticated")  # unreachable behind Access; fail closed anyway
    limiter: WindowLimiter = current_app.extensions["member_limiter"]
    allowed, retry = limiter.allow(viewer)
    if not allowed:
        out = write_fragment(429, "")
        out.headers["Retry-After"] = str(retry_after_seconds(retry))
        return out
    emails: list[str] = []
    prefix, valid = normalize_member_prefix(request.args.get("q", ""))
    if valid:
        try:
            emails = list(store().search_members(prefix, prefix_upper(prefix), viewer, MAX_SUGGESTIONS))
        except Exception as exc:
            log.error("search members failed class=%s", type(exc).__name__)
            return write_fragment(500, "")
    return fragment(render_macro("members.html", "member_options", emails))


def register(app: Flask) -> None:
    # One limiter per app instance, on the app's clock (a test drives it).
    app.extensions["member_limiter"] = WindowLimiter(SEARCH_LIMIT, SEARCH_WINDOW_S, clock=app.extensions["deps"].clock)
    app.add_url_rule("/members", endpoint="members", view_func=search_members, methods=["GET"], provide_automatic_options=False)
