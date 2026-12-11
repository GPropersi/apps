"""What the page templates share (go-htmx `views/layout.templ`, `notes.templ`, `task.templ`, `members.templ`): the
htmx-config constant, the copy constants, the view dataclasses, the note time label and the macro renderers."""

from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any

from flask import current_app

from appplatform.zone import SCHEDULE_ZONE

# The content of the htmx-config meta tag: eval, script tags and indicator styles off, no history cache (a snapshot could
# hold a one-time secret), same-origin requests only, and the response-handling table that decides which statuses swap and
# which are errors (app.js and test_views_layout.py pin it). Equal to go-htmx's `HTMXConfig`, character for character.
HTMX_CONFIG = (
    '{"includeIndicatorStyles":false,"allowEval":false,"allowScriptTags":false,"selfRequestsOnly":true,'
    '"historyCacheSize":0,"refreshOnHistoryMiss":true,"responseHandling":[{"code":"204","swap":false},'
    '{"code":"2..","swap":true},{"code":"40[13]","swap":false,"error":true},{"code":"41[35]","swap":false,"error":true},'
    '{"code":"4..","swap":true,"error":false},{"code":"500","swap":true,"error":false},'
    '{"code":"...","swap":false,"error":true}]}'
)

# Copy shared by the handlers and the templates (the templates carry the same text; test_views.py pins both).
NOTE_FIELD_ERROR_TEXT = "Write something first (up to 200 characters)."
TASK_QUEUED_TEXT = "Queued. It will show up in your notes in a few seconds."
TASK_QUEUE_FULL_TEXT = "Too many background tasks are waiting. Try again in a few minutes."
TASK_FAILED_TEXT = "Something went wrong on our side. Try again in a minute."
LIST_FAILED_TEXT = "Something went wrong on our side. Try again in a minute."
NOTE_ADDED_TEXT = "Note added."
NOTES_REFRESHED_TEXT = "Notes refreshed."

# English names, fixed here so the label never depends on the process locale (strftime would).
MONTHS = ("Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec")
MERIDIEMS = ("AM", "PM")


@dataclass(frozen=True)
class NoteView:
    text: str
    by: str
    datetime: str  # RFC3339 UTC, for the <time datetime> attribute
    label: str  # "Jan 2, 2006, 3:04 PM PST" in the schedule zone


@dataclass(frozen=True)
class NotesSection:
    notes: list[NoteView] = field(default_factory=list)
    list_error: bool = False
    value: str = ""
    field_error: bool = False
    autofocus: bool = False
    add_alert: str = ""


@dataclass(frozen=True)
class TaskSection:
    queued: bool = False
    status: str = ""
    alert: str = ""


def _utc(moment: datetime) -> datetime:
    """The moment as an aware UTC datetime (a naive one is taken as UTC, as the database stores it)."""
    if moment.tzinfo is None:
        return moment.replace(tzinfo=timezone.utc)
    return moment.astimezone(timezone.utc)


def rfc3339_utc(moment: datetime) -> str:
    """`2006-01-02T15:04:05Z`, built from the fields (no strftime, no fractional seconds)."""
    utc = _utc(moment)
    return f"{utc.year:04d}-{utc.month:02d}-{utc.day:02d}T{utc.hour:02d}:{utc.minute:02d}:{utc.second:02d}Z"


def time_label(moment: datetime) -> str:
    """Go's `Jan 2, 2006, 3:04 PM MST` in the schedule zone, from the datetime fields and the fixed English tables."""
    local = _utc(moment).astimezone(SCHEDULE_ZONE)
    hour12 = local.hour % 12 or 12
    meridiem = MERIDIEMS[1 if local.hour >= 12 else 0]
    return f"{MONTHS[local.month - 1]} {local.day}, {local.year}, {hour12}:{local.minute:02d} {meridiem} {local.tzname()}"


def note_view(item: Any) -> NoteView:
    return NoteView(text=item.text, by=item.created_by, datetime=rfc3339_utc(item.created_at), label=time_label(item.created_at))


def render_macro(template: str, macro: str, *args: Any) -> str:
    """Call one Jinja macro and return its text. The macro module keeps autoescape on; nothing is marked safe here."""
    module = current_app.jinja_env.get_template(template).module
    return str(getattr(module, macro)(*args))
