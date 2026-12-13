"""Small helpers every route module shares (go-htmx `helpers.go`): the plain-text reply, the viewer identity form and the
accessors for what `create_app` stores on the app."""

from typing import Any

from flask import Response, current_app, g, request

# Go's `strings.TrimSpace` set (`unicode.IsSpace`); Python's `str.strip()` differs (it also trims U+001C-U+001F).
# Listed as code points so no invisible character sits in the source.
_GO_SPACE_CODE_POINTS = (
    0x09, 0x0A, 0x0B, 0x0C, 0x0D, 0x20, 0x85, 0xA0, 0x1680,
    0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200A,
    0x2028, 0x2029, 0x202F, 0x205F, 0x3000,
)
GO_SPACE = "".join(chr(cp) for cp in _GO_SPACE_CODE_POINTS)


def plain(status: int, message: str, headers: dict[str, str] | None = None) -> Response:
    """A short text/plain reply: the 404, 405 and refusal writer. It never sets X-App-Fragment or HX-* headers."""
    out = Response(message + "\n", status=status, content_type="text/plain; charset=utf-8")
    for name, value in (headers or {}).items():
        out.headers[name] = value
    return out


def see_other(location: str) -> Response:
    """A 303 with no body (Go's `http.Redirect` writes none for a POST)."""
    out = Response("", status=303)
    out.headers["Location"] = location
    return out


def is_hx() -> bool:
    """True for an htmx request."""
    return request.headers.get("HX-Request") == "true"


def member_viewer() -> str:
    """The viewer identity in the form the members table and the limiter use: trimmed and lower-cased. Empty means no
    identity (unreachable behind Access; every caller still fails closed)."""
    return str(g.get("email", "")).strip(GO_SPACE).lower()


def deps() -> Any:
    return current_app.extensions["deps"]


def store() -> Any:
    return current_app.extensions["store"]
