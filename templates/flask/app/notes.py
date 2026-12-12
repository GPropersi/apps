"""`GET /notes` and `POST /notes` (go-htmx `notes.go`): the notes list fragment and the add-note form."""

import logging

from flask import Flask, Response, request

from app.helpers import GO_SPACE, deps, is_hx, member_viewer, plain, see_other, store
from app.responses import fragment, fragment_error, full_page_error, load_notes
from app.views import (
    LIST_FAILED_TEXT, NOTE_ADDED_TEXT, NOTES_REFRESHED_TEXT, render_macro,
)

log = logging.getLogger("app.notes")

MAX_TEXT_CHARS = 200


def valid_note_text(raw: str) -> tuple[str, bool]:
    """Trim (Go's TrimSpace set), then 1 to 200 characters with no NUL (Postgres text cannot hold NUL)."""
    text = raw.strip(GO_SPACE)
    if not 1 <= len(text) <= MAX_TEXT_CHARS or "\x00" in text:
        return "", False
    return text, True


def list_notes() -> Response:
    """The list region plus a "Notes refreshed." status. A store failure is a retargeted list-error fragment (that region
    is the list, so nothing else is lost). `?status=task` puts the status in #task-status; any other value is plain."""
    notes, list_error = load_notes()
    if list_error:
        return fragment_error(500, "#notes-region", render_macro("notes.html", "notes_region", [], True))
    status = deps().status_counter.next(NOTES_REFRESHED_TEXT)
    task = request.args.get("status") == "task"
    return fragment(render_macro("notes.html", "notes_refreshed", notes, False, status, task))


def create_note() -> Response:
    """htmx gets the new list plus out-of-band resets; a plain form post gets 303 back to `/`."""
    email = member_viewer()
    if not email:
        return plain(401, "unauthenticated")  # unreachable behind Access; fail closed anyway
    raw = request.form.get("text", "")
    text, valid = valid_note_text(raw)
    if not valid:
        if is_hx():
            return fragment_error(422, "#add-alert", render_macro("notes.html", "note_field_error_fragment", raw))
        return full_page_error(422, notes={"value": raw, "field_error": True, "autofocus": True})
    try:
        store().create_item(text, email, "user")
    except Exception as exc:
        log.error("create note failed class=%s", type(exc).__name__)
        if is_hx():
            return fragment_error(500, "#add-alert", render_macro("notes.html", "add_alert_fragment", LIST_FAILED_TEXT))
        return full_page_error(500, notes={"add_alert": LIST_FAILED_TEXT})
    if not is_hx():
        return see_other("/")
    notes, list_error = load_notes()
    status = deps().status_counter.next(NOTE_ADDED_TEXT)
    return fragment(render_macro("notes.html", "note_added", notes, list_error, status))


def notes_view() -> Response:
    return create_note() if request.method == "POST" else list_notes()


def register(app: Flask) -> None:
    app.add_url_rule("/notes", endpoint="notes", view_func=notes_view, methods=["GET", "POST"], provide_automatic_options=False)
