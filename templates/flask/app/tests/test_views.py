"""Ports go-htmx views_test.go for the notes, task and member fragments: every Jinja macro is rendered from the committed
inputs table (`golden/inputs.json`) and compared with the golden file a go-htmx Go test generated from the templ views.
The goldens are byte-identical copies (check-template-copies.sh); an owner who edits a `.templ` regenerates them there.

Whitespace is normalised on both sides: ASCII whitespace runs collapse to one space and the ends are trimmed. The
normaliser never touches U+200B (the status alternation), which is not ASCII whitespace."""

import json
import re
from pathlib import Path
from typing import Any

import pytest

from app.status import ZERO_WIDTH_SPACE, StatusCounter
from app.views import (
    LIST_FAILED_TEXT, NOTE_FIELD_ERROR_TEXT, TASK_QUEUED_TEXT, NotesSection, NoteView, TaskSection, render_macro,
)
from harness import Harness

GOLDEN = Path(__file__).parent / "golden"
FIXTURES = json.loads((GOLDEN / "inputs.json").read_text(encoding="utf-8"))["fixtures"]
_ASCII_WS = " \t\n\r\f\v"
_WS_RUN = re.compile(r"[ \t\n\r\f\v]+")


def normalise(html: str) -> str:
    return _WS_RUN.sub(" ", html).strip(_ASCII_WS)


def notes_of(rows: list[dict[str, str]] | None) -> list[NoteView]:
    return [NoteView(**row) for row in rows or []]


def status_of(fixture: dict[str, Any]) -> str:
    """The status a handler would pass: the base message through a fresh counter at the fixture's state."""
    base = fixture.get("status", "")
    return StatusCounter(start=fixture.get("status_counter", 0)).next(base) if base else ""


def render(fixture: dict[str, Any]) -> str:
    view = fixture["view"]
    section = fixture.get("section", {})
    task_section = fixture.get("task_section", {})
    notes = notes_of(fixture.get("notes"))
    calls = {
        "Notes": ("notes.html", "notes", (NotesSection(**{**section, "notes": notes_of(section.get("notes"))}),)),
        "AddAlertFragment": ("notes.html", "add_alert_fragment", (fixture.get("message", ""),)),
        "NoteInput": ("notes.html", "note_input", (
            fixture.get("value", ""), fixture.get("invalid", False), fixture.get("autofocus", False),
            fixture.get("data_focus", False), fixture.get("oob", False),
        )),
        "NoteMessage": ("notes.html", "note_message", (fixture.get("invalid", False),)),
        "AddStatusContent": ("notes.html", "add_status_content", (status_of(fixture),)),
        "AddStatusOOB": ("notes.html", "add_status_oob", (status_of(fixture),)),
        "NotesRegion": ("notes.html", "notes_region", (notes, fixture.get("list_error", False))),
        "NoteAdded": ("notes.html", "note_added", (notes, fixture.get("list_error", False), status_of(fixture))),
        "NotesRefreshed": ("notes.html", "notes_refreshed", (
            notes, fixture.get("list_error", False), status_of(fixture), fixture.get("task", False),
        )),
        "NoteFieldErrorFragment": ("notes.html", "note_field_error_fragment", (fixture.get("value", ""),)),
        "Task": ("task.html", "task", (TaskSection(
            queued=task_section.get("queued", False), status=status_of(fixture), alert=task_section.get("alert", ""),
        ),)),
        "TaskAlertFragment": ("task.html", "task_alert_fragment", (fixture.get("message", ""),)),
        "TaskStatusContent": ("task.html", "task_status_content", (status_of(fixture),)),
        "TaskStatusOOB": ("task.html", "task_status_oob", (status_of(fixture),)),
        "RefreshNotesButton": ("task.html", "refresh_notes_button", ()),
        "TaskQueued": ("task.html", "task_queued", (status_of(fixture),)),
        "MemberOptions": ("members.html", "member_options", (fixture.get("emails", []),)),
    }
    template, macro, args = calls[view]
    return render_macro(template, macro, *args)


@pytest.fixture(scope="module")
def app_context():
    with Harness().app.app_context():
        yield


def test_the_golden_directory_and_the_fixture_table_list_the_same_names():
    names = [fixture["name"] for fixture in FIXTURES]
    assert len(names) == len(set(names)) and names
    on_disk = sorted(path.stem for path in GOLDEN.glob("*.html"))
    assert on_disk == sorted(names)


@pytest.mark.parametrize("fixture", FIXTURES, ids=[f["name"] for f in FIXTURES])
def test_every_fragment_matches_its_golden(app_context, fixture):
    golden = (GOLDEN / (fixture["name"] + ".html")).read_text(encoding="utf-8")
    assert normalise(render(fixture)) == normalise(golden)


def test_the_normaliser_collapses_ascii_whitespace_only():
    assert normalise("  a \t\n b  ") == "a b"
    assert normalise("a" + ZERO_WIDTH_SPACE) == "a" + ZERO_WIDTH_SPACE  # U+200B is not whitespace here
    assert normalise("a b") == "a b"  # nor is a no-break space


def test_the_status_alternation_is_in_the_goldens(app_context):
    plain_text = next(f for f in FIXTURES if f["name"] == "add_status_content_message")
    suffixed = next(f for f in FIXTURES if f["name"] == "add_status_content_suffixed")
    assert not render(plain_text).endswith(ZERO_WIDTH_SPACE) and render(suffixed).endswith(ZERO_WIDTH_SPACE)


def test_user_text_is_escaped_never_marked_safe(app_context):
    html = render_macro("notes.html", "note_input", '"><script>x</script>', False, False, False, False)
    assert "<script>" not in html and "&lt;script&gt;" in html and "&#34;" in html


def test_the_copy_constants_match_the_templates(app_context):
    assert NOTE_FIELD_ERROR_TEXT in render_macro("notes.html", "note_message", True)
    assert LIST_FAILED_TEXT in render_macro("notes.html", "notes_region", [], True)
    assert any(f.get("status") == TASK_QUEUED_TEXT for f in FIXTURES)  # the inputs table uses the handlers' own copy
