"""Cross-site and body-size guards for state-changing requests (port of go-react `stateChanging` and go-htmx `formGuard`).

`state_change_refusal` is pure: it looks only at the method, headers and Host, and returns the refusal to send or None.
The body cap is enforced by the caller while it streams the body (a counting read of at most `BODY_CAP` bytes); this
module checks the declared Content-Length only. Fail closed: anything not provably same-site is refused.

Order, json mode: 403 `cross_site`, 415 `unsupported_media_type`, 413 `too_large`.
Order, form mode:  403 `forbidden` (adds the same-origin proof), 415 `unsupported_media_type`, 413 `too_large`.
"""

import re
from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from typing import Literal

BODY_CAP = 4096

_SAFE_METHODS = frozenset({"GET", "HEAD", "OPTIONS"})
_TOKEN = r"[!#$%&'*+.^_`|~0-9A-Za-z-]+"
_PARAM = rf"({_TOKEN})\s*=\s*(?:{_TOKEN}|\"(?:[^\"\\]|\\.)*\")"
_MEDIA_RE = re.compile(rf"^({_TOKEN}/{_TOKEN})\s*((?:;\s*{_PARAM}\s*)*);?\s*$")
_PARAM_NAME_RE = re.compile(rf";\s*{_PARAM}")

_JSON = "application/json"
_FORM = "application/x-www-form-urlencoded"


@dataclass(frozen=True)
class Refusal:
    """The reply to send: an HTTP status and a short code (json mode: the error code; form mode: derive the text)."""

    status: int
    code: str


def _pairs(headers: Mapping[str, str] | Iterable[tuple[str, str]]) -> list[tuple[str, str]]:
    items = headers.items() if isinstance(headers, Mapping) else headers
    return [(name.lower(), value) for name, value in items]


def _media_type(value: str) -> str | None:
    """The lower-cased media type, or None for an absent or malformed value (Go: `mime.ParseMediaType` error)."""
    m = _MEDIA_RE.match(value.strip())
    if m is None:
        return None
    names = [p.group(1).lower() for p in _PARAM_NAME_RE.finditer(m.group(2))]
    if len(set(names)) != len(names):
        return None  # Go rejects a repeated parameter name
    return m.group(1).lower()


def _cross_site(fetch_site: str, origins: list[str], host: str) -> bool:
    if fetch_site == "cross-site":
        return True
    own = "https://" + host
    return any(origin != own for origin in origins)


def _same_origin_proven(fetch_site: str | None, origins: list[str]) -> bool:
    if fetch_site == "same-origin":
        return True
    if fetch_site is None:
        return len(origins) > 0
    return False


def state_change_refusal(
    method: str,
    headers: Mapping[str, str] | Iterable[tuple[str, str]],
    host: str,
    *,
    mode: Literal["json", "form"],
) -> Refusal | None:
    """Return the refusal for a state-changing request, or None when it may proceed to the body read.

    `headers` is a mapping or an iterable of (name, value) pairs (repeated names allowed; an Origin repeated with one
    foreign value is refused). GET, HEAD and OPTIONS are not state-changing and pass.
    """
    if method.upper() in _SAFE_METHODS:
        return None
    if mode not in ("json", "form"):
        return Refusal(403, "forbidden")  # fail closed on an unknown mode

    pairs = _pairs(headers)
    origins = [v for k, v in pairs if k == "origin"]
    fetch_sites = [v for k, v in pairs if k == "sec-fetch-site"]
    fetch_site = (fetch_sites[0] if fetch_sites else "") or None  # an empty value is absent, as in Go's Header.Get
    content_types = [v for k, v in pairs if k == "content-type"]
    content_lengths = [v for k, v in pairs if k == "content-length"]

    if _cross_site(fetch_site or "", origins, host):
        return Refusal(403, "cross_site" if mode == "json" else "forbidden")
    if mode == "form" and not _same_origin_proven(fetch_site, origins):
        return Refusal(403, "forbidden")

    want = _JSON if mode == "json" else _FORM
    if not content_types or _media_type(content_types[0]) != want:
        return Refusal(415, "unsupported_media_type")

    if content_lengths:
        raw = content_lengths[0].strip()
        if not (raw.isascii() and raw.isdigit()):
            return Refusal(400, "bad_request")  # net/http answers an unparseable Content-Length with 400
        digits = raw.lstrip("0") or "0"
        if len(digits) > len(str(BODY_CAP)) or int(digits) > BODY_CAP:  # length first: int() caps at 4300 digits
            return Refusal(413, "too_large")
    return None
