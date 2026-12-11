"""Fragment and full-page replies (go-htmx `fragment_error.go` and the page builder in `notes.go`)."""

import logging
from dataclasses import replace
from typing import Any

from flask import Response, g, render_template, request

from app.helpers import deps, is_hx, store
from app.phone import phone_section
from app.views import TASK_QUEUED_TEXT, NotesSection, NoteView, PhoneSection, TaskSection, note_view

log = logging.getLogger("app.responses")

_HTML = "text/html; charset=utf-8"


def write_fragment(status: int, body: str, retarget: str = "") -> Response:
    """A fragment reply. `X-App-Fragment: 1` is what app.js swaps on; `Vary: HX-Request` keeps a cache from mixing the
    fragment with a page. The retarget headers go out only for an htmx request: a direct navigation gets the bare
    fragment without them."""
    out = Response(body, status=status, content_type=_HTML)
    out.headers.add("Vary", "HX-Request")
    out.headers["X-App-Fragment"] = "1"
    if retarget and is_hx():
        out.headers["HX-Retarget"] = retarget
        out.headers["HX-Reswap"] = "innerHTML"
    return out


def fragment(body: str) -> Response:
    """A successful fragment (200)."""
    return write_fragment(200, body)


def fragment_error(status: int, retarget: str, body: str) -> Response:
    """A server-side fragment error, retargeted at the section's persistent alert region (htmx only)."""
    return write_fragment(status, body, retarget)


def load_notes() -> tuple[list[NoteView], bool]:
    """The newest notes and whether the list failed. A store failure, a pool checkout timeout included, is logged by
    class only and reported as a list error (the page and the fragments still render)."""
    try:
        rows = store().list_items()
    except Exception as exc:
        log.error("list notes failed class=%s", type(exc).__name__)
        return [], True
    return [note_view(row) for row in rows], False


def build_page() -> tuple[NotesSection, TaskSection, PhoneSection]:
    """The full page's sections. `?queued=1` shows the queued state on a GET only; any other value is ignored. The phone
    section is empty (not rendered) unless the app declares `notifs: true`."""
    notes, list_error = load_notes()
    section = NotesSection(notes=notes, list_error=list_error)
    task = TaskSection()
    if request.method == "GET" and request.args.get("queued") == "1":
        task = TaskSection(queued=True, status=deps().status_counter.next(TASK_QUEUED_TEXT))
    return section, task, phone_section()


def write_page(status: int, notes: NotesSection, task: TaskSection, phone: PhoneSection | None = None) -> Response:
    """The full page with the given status."""
    body = render_template(
        "layout.html", title=deps().display_name, email=g.email, notes_section=notes, task_section=task,
        phone_section=phone or PhoneSection(),
    )
    out = Response(body, status=status, content_type=_HTML)
    out.headers.add("Vary", "HX-Request")
    return out


def full_page_error(status: int, *, notes: dict[str, Any] | None = None, task: dict[str, Any] | None = None) -> Response:
    """A no-JS failure: the whole page with the same status, the message in the section's alert region (or, for a field
    error, the field's message with the value kept). `notes` and `task` are field overrides for the two sections."""
    section, task_section, phone = build_page()
    return write_page(status, replace(section, **(notes or {})), replace(task_section, **(task or {})), phone)

