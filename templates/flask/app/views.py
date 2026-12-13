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

# Phone notifications copy (go-htmx `views/phone.templ`, verbatim; the templates carry the same text for the inline ones).
DEST_ADDED_TEXT = "Destination added."
DEST_WORKING_TEXT = "That destination is working again."
DEST_STILL_STALE_TEXT = "That destination is still not working. Check the address, then tap Check again."
DEST_REMOVED_TEXT = "That destination was removed."
DEST_ALREADY_WORKING_TEXT = "That destination is already working."
DEST_NOT_FOUND_TEXT = "That destination isn't available any more."
DEST_STALE_TEXT = "That destination didn't accept the test, so it's marked stale. Check the address, then tap Check again."
DEST_LIMIT_TEXT = "You have reached the limit of 10 notification destinations."
DEST_LABEL_ERR_TEXT = "Enter a label of up to 50 characters."
DEST_URL_INVALID_TEXT = "That address doesn't look right. Check it and try again."
DEST_URL_NOT_PUBLIC_TEXT = "That address isn't reachable from the internet."
DEST_HINT_DISCORD_TEXT = "Paste a Discord webhook address"
DEST_HINT_WEBHOOK_TEXT = "Your app will receive a signed POST; a signing secret is shown once after you add it"
DEST_REMOVE_NOTE = "This app doesn't store the address, so adding it again means pasting it again. A webhook gets a new signing secret."
WEBHOOK_SECRET_INTRO = "Your webhook receiver uses this to check that messages really come from us."
WEBHOOK_SECRET_ONCE_HINT = "Shown only once and never stored by this app. Copy it before you leave this page."
WEBHOOK_SECRET_LOST_HINT = "Lost it? Remove this destination and add it again."
PHONE_UNKNOWN_TEXT = "Phone status is unavailable right now. Try again in a minute."
PHONE_REFRESH_FAILED_TEXT = "Couldn't refresh the list. Reload the page."
NOTIFY_UNAVAILABLE_TEXT = "Notifications are unavailable right now. Try again in a minute."
PHONE_INTERNAL_TEXT = "Something went wrong on our side. Try again in a minute."
RATE_LIMITED_TEXT = "Too many tries. Wait a minute and try again."
NTFY_NOT_SET_UP_TEXT = "Phone notifications aren't set up yet."
TEST_SENT_PHONE_TEXT = "Test sent to your phone. It can take a few seconds to arrive."
PHONE_NOSCRIPT_TEXT = "The phone section needs JavaScript. Turn it on to set up phone notifications."
NTFY_SECRET_TITLE = "Your phone notification password"
NTFY_SETUP_INTRO = "Install the ntfy app, then follow the setup page to subscribe."
NTFY_SECRET_SHOWN_ONCE_HINT = "Shown only once. It replaces any earlier password for this person. Copy it before you leave this page."
NTFY_SECRET_LOST_HINT = "Lost it? Use Generate a new password in the Phone notifications section."
NTFY_SETUP_PANEL_HINT = "Your password was shown once when you set this up. If you lost it, generate a new one."
NTFY_RESET_QUESTION = "Generate a new password?"
NTFY_RESET_NOTE = "The old password stops working. You will need to enter the new one in the ntfy app."
PHONE_DESCRIPTION = "Get notifications from this app on your phone with ntfy, or send them to a Discord or webhook address."


def dest_test_sent_text(label: str) -> str:
    return "Test sent to " + label + ". It can take a few seconds to arrive."


# The copy phone.html prints, exposed to the templates as the `copy` global so the text lives in one place.
PHONE_COPY = {
    "description": PHONE_DESCRIPTION, "noscript": PHONE_NOSCRIPT_TEXT, "remove_note": DEST_REMOVE_NOTE,
    "hint_discord": DEST_HINT_DISCORD_TEXT, "hint_webhook": DEST_HINT_WEBHOOK_TEXT,
    "ntfy_intro": NTFY_SETUP_INTRO, "ntfy_panel_hint": NTFY_SETUP_PANEL_HINT, "ntfy_title": NTFY_SECRET_TITLE,
    "ntfy_once": NTFY_SECRET_SHOWN_ONCE_HINT, "ntfy_lost": NTFY_SECRET_LOST_HINT,
    "webhook_intro": WEBHOOK_SECRET_INTRO, "webhook_once": WEBHOOK_SECRET_ONCE_HINT, "webhook_lost": WEBHOOK_SECRET_LOST_HINT,
    "reset_question": NTFY_RESET_QUESTION, "reset_note": NTFY_RESET_NOTE, "refresh_failed": PHONE_REFRESH_FAILED_TEXT,
}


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


@dataclass(frozen=True)
class DestinationView:
    """One destination row. It never carries the address, only the 3-character hint."""

    id: int
    kind: str
    label: str
    hint: str
    stale: bool = False


@dataclass(frozen=True)
class PhoneBody:
    """What #phone-body renders. `focus_dest` is a destination id (0 for none)."""

    set_up: bool = False
    setup_url: str = ""
    collapsed: bool = False
    focus_toggle: bool = False
    destinations: list[DestinationView] = field(default_factory=list)
    focus_dest: int = 0
    focus_label: bool = False
    focus_heading: bool = False


@dataclass(frozen=True)
class PhoneSection:
    """The phone section of the full page; `enabled` is false without `notifs: true` in app.yaml."""

    enabled: bool = False
    read_failed: bool = False
    alert: str = ""
    body: PhoneBody = field(default_factory=PhoneBody)


@dataclass(frozen=True)
class NtfySecret:
    password: str
    setup_url: str
    kind: str = "ntfy"


@dataclass(frozen=True)
class WebhookSecret:
    label: str
    secret: str
    kind: str = "webhook"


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
