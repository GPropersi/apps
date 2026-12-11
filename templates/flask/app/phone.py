"""One person's phone state and its view models (go-htmx `notify.go`: `readPhoneState`, `phoneBody`, `phoneSection`). Shared by
the full page (`responses.build_page`) and the notify routes."""

import logging
from dataclasses import dataclass

from app.helpers import deps, member_viewer, store
from app.store import Destination
from app.views import PHONE_UNKNOWN_TEXT, DestinationView, PhoneBody, PhoneSection
from appplatform.notifs import notifs_app_id
from appplatform.notifs_flow import notifs_setup_url

log = logging.getLogger("app.phone")


@dataclass(frozen=True)
class PhoneState:
    ntfy_user_id: str  # empty when not set up
    destinations: list[Destination]


def read_phone_state(email: str) -> PhoneState:
    """A person with no notifs_users row is simply not set up. Any store failure (a pool timeout included) propagates;
    each caller decides how to answer and logs the class only."""
    ntfy_user_id = store().get_ntfy_user_id(email) or ""
    return PhoneState(ntfy_user_id=ntfy_user_id, destinations=store().list_destinations(email))


def setup_url(user_id: str) -> str:
    """The link to the phone-setup page for this person. An invalid `notifs_id` has no app id (no notifier is built for it
    either), so no link is made from it."""
    declared = deps().declared_app
    try:
        app_id = notifs_app_id(declared.notifs_id)
    except ValueError:
        app_id = ""
    return notifs_setup_url(app_id, user_id, declared.name)


def destination_view(d: Destination, stale: bool | None = None) -> DestinationView:
    """Label, kind and the 3-character hint, never the address."""
    return DestinationView(id=d.id, kind=d.kind, label=d.label, hint=d.hint, stale=d.stale if stale is None else stale)


def phone_body(state: PhoneState, collapsed: bool) -> PhoneBody:
    set_up = state.ntfy_user_id != ""
    return PhoneBody(
        set_up=set_up,
        setup_url=setup_url(state.ntfy_user_id) if set_up else "",
        collapsed=collapsed,
        destinations=[destination_view(d) for d in state.destinations],
    )


def phone_section() -> PhoneSection:
    """The phone section of the full page. A failed phone read never fails the page: the shell renders with an empty
    #phone-body and the message in #phone-alert."""
    if not deps().declared_app.notifs:
        return PhoneSection()
    email = member_viewer()
    if not email:
        return PhoneSection(enabled=True, read_failed=True, alert=PHONE_UNKNOWN_TEXT)
    try:
        state = read_phone_state(email)
    except Exception as exc:
        log.error("phone state read failed step=page class=%s", type(exc).__name__)
        return PhoneSection(enabled=True, read_failed=True, alert=PHONE_UNKNOWN_TEXT)
    return PhoneSection(enabled=True, body=phone_body(state, False))
