"""The SPA catch-all (go-react `spa.go`): serves the Vite build, and is the router's fallback for every path no route
matched, so a real route (`/healthz`, `/_jobs/*`, `/api/*`) always wins.

A real file is served as is: `assets/*` (hashed names) with a year-long immutable cache, everything else no-cache. A
missing path under `assets/`, or one with a file extension (so `/favicon.ico` too), is a plain-text 404; any other
missing path is a client-side route and gets `index.html` with 200. Methods other than GET and HEAD are 405 with
`Allow: GET, HEAD`. `/api` paths are never served from here: they go to the fallback the router had before, which
answers the JSON 404 behind the Access gate.
"""

import errno
import mimetypes
import posixpath
from pathlib import Path

from starlette.concurrency import run_in_threadpool
from starlette.responses import PlainTextResponse, Response
from starlette.types import ASGIApp, Receive, Scope, Send

from app.replies import is_api_path

CACHE_HASHED = "public, max-age=31536000, immutable"
CACHE_NONE = "no-cache"
ASSETS = "assets"
INDEX = "index.html"
ALLOWED_METHODS = ("GET", "HEAD")
# The types a Vite build and `public/` produce, pinned so they do not depend on the host's mime tables.
KNOWN_TYPES = {
    ".html": "text/html",
    ".js": "text/javascript",
    ".mjs": "text/javascript",
    ".css": "text/css",
    ".svg": "image/svg+xml",
    ".json": "application/json",
    ".map": "application/json",
    ".webmanifest": "application/manifest+json",
    ".txt": "text/plain",
    ".ico": "image/x-icon",
    ".png": "image/png",
    ".woff2": "font/woff2",
}


def clean_name(request_path: str) -> str:
    """The path relative to the build directory, cleaned like Go's `path.Clean("/"+p)`: no `..` can climb out, repeated
    slashes collapse, and the root is `index.html`."""
    name = posixpath.normpath("/" + request_path.lstrip("/")).lstrip("/")
    return name or INDEX


def read_file(root: Path, name: str) -> bytes | None:
    """The file's bytes, or None when the name is not a regular file (missing, a directory, an invalid name). Any other
    OS error (permissions, a too-long name) propagates: present but unreadable is a 500, never a client route."""
    try:
        return (root / name).read_bytes()
    except (FileNotFoundError, NotADirectoryError, IsADirectoryError, ValueError):
        return None
    except OSError as exc:
        # A name no file can have (a segment over 255 bytes) or a symlink loop is not a file, as in Go's embedded FS.
        if exc.errno in (errno.ENAMETOOLONG, errno.ELOOP):
            return None
        raise


def content_type(name: str) -> str:
    guessed = KNOWN_TYPES.get(posixpath.splitext(name)[1].lower())
    if guessed is None:
        guessed, _ = mimetypes.guess_type(name)
    if guessed is None:
        return "application/octet-stream"
    return guessed + "; charset=utf-8" if guessed.startswith("text/") else guessed


class SpaApp:
    """ASGI app for the router's `default`; `fallback` is what the router used before (its own 404)."""

    def __init__(self, root: Path, fallback: ASGIApp):
        self._root = root
        self._fallback = fallback

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http" or is_api_path(scope["path"]):
            await self._fallback(scope, receive, send)
            return
        response = await self._respond(scope["method"], scope["path"])
        await response(scope, receive, send)

    async def _respond(self, method: str, request_path: str) -> Response:
        if method not in ALLOWED_METHODS:
            return PlainTextResponse("method not allowed\n", status_code=405, headers={"Allow": ", ".join(ALLOWED_METHODS)})
        name = clean_name(request_path)
        try:
            data = await run_in_threadpool(read_file, self._root, name)
            if data is None:
                if name == ASSETS or name.startswith(ASSETS + "/") or "." in name.rsplit("/", 1)[-1]:
                    return PlainTextResponse("not found\n", status_code=404)
                name = INDEX
                data = await run_in_threadpool(read_file, self._root, name)
                if data is None:
                    return PlainTextResponse("not found\n", status_code=404)
        except OSError:
            return PlainTextResponse("internal error\n", status_code=500)
        cache = CACHE_HASHED if name.startswith(ASSETS + "/") else CACHE_NONE
        headers = {"Cache-Control": cache, "Content-Type": content_type(name), "Content-Length": str(len(data))}
        return Response(data if method == "GET" else b"", status_code=200, headers=headers)
