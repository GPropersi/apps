"""The destination routes (add, check, test, remove and the remove confirm), ported from go-htmx
`notify_destinations_test.go`. Addresses below are RFC 2606 example hosts and a made-up Discord path, never real."""

import logging
import re
import threading
from urllib.parse import urlencode

import pytest

from app.notify import MAX_DESTINATIONS
from app.status import ZERO_WIDTH_SPACE
from app.views import (
    DEST_ADDED_TEXT, DEST_ALREADY_WORKING_TEXT, DEST_HINT_DISCORD_TEXT, DEST_HINT_WEBHOOK_TEXT, DEST_LABEL_ERR_TEXT,
    DEST_LIMIT_TEXT, DEST_NOT_FOUND_TEXT, DEST_REMOVE_NOTE, DEST_REMOVED_TEXT, DEST_STALE_TEXT, DEST_STILL_STALE_TEXT,
    DEST_URL_INVALID_TEXT, DEST_URL_NOT_PUBLIC_TEXT, DEST_WORKING_TEXT, NOTIFY_UNAVAILABLE_TEXT, PHONE_INTERNAL_TEXT,
    PHONE_REFRESH_FAILED_TEXT, RATE_LIMITED_TEXT, WEBHOOK_SECRET_ONCE_HINT, dest_test_sent_text,
)
from appplatform.guard import BODY_CAP
from appplatform.notifs import NotifsError
from appplatform.notifs_flow import MSG_NO_PERSONAL_DST
from fakes import EMAIL, GOOD_TOKEN
from harness import (
    HOST, OTHER_EMAIL, OTHER_TOKEN, Harness, TwoPeopleVerifier, error_fragment, esc, focus_targets, form_headers,
    notify_harness, set_up, text_of,
)

DISCORD_URL = "https://discord.com/api/webhooks/777/distinct-discord-token"
WEBHOOK_URL = "https://hooks.example.net/in/distinct-webhook-path"
URL_MARKER = "distinct-"


def add_form(kind: str, label: str, url: str) -> dict[str, str]:
    return {"kind": kind, "label": label, "url": url}


def fixture(hn: Harness) -> tuple[int, int, int]:
    """The viewer's two destinations (Alpha, and Beta which is stale) plus one that belongs to someone else."""
    set_up(hn)
    target = hn.db.add_dest(EMAIL, 501, "discord", "Alpha", "abc")
    stale = hn.db.add_dest(EMAIL, 502, "webhook", "Beta", "xyz")
    hn.db.dest(stale)["stale"] = True
    foreign = hn.db.add_dest(OTHER_EMAIL, 503, "discord", "Secretive", "zzz")
    return target, stale, foreign


def dest_path(dest_id: int, action: str) -> str:
    return f"/notify/destinations/{dest_id}/{action}"


def row_of(body: str, dest_id: int) -> str:
    start = body.index(f'<li id="dest-{dest_id}"')
    return body[start : start + body[start:].index("</li>")]


def main_part(body: str) -> str:
    """The response before its first out-of-band element, i.e. what lands in the target."""
    i = body.find("hx-swap-oob=")
    if i < 0:
        return body
    return body[: body.rfind("<", 0, i)]


def section(body: str, start: str, end: str) -> str:
    i = body.index(start)
    j = body.find(end, i)
    return body[i:] if j < 0 else body[i:j]


def sends(hn: Harness) -> int:
    return len(hn.deps.notifs.sends)


# ---- routing -------------------------------------------------------------------------------------------------------


def test_a_destination_row_is_scoped_to_the_viewer_and_never_shows_an_address():
    hn = notify_harness()
    target, stale, foreign = fixture(hn)
    for path in ("/notify", "/notify?setup=hidden", "/"):
        body = text_of(hn.hx_get(path) if path != "/" else hn.get(path))
        a, b = row_of(body, target), row_of(body, stale)
        for marker in ("Alpha", "discord · abc", 'aria-label="Send test to Alpha"', 'aria-label="Remove destination Alpha"'):
            assert marker in a
        assert "stale" not in a
        for marker in ("Beta", "webhook · xyz · stale, not used", 'aria-label="Check again: Beta"',
                       'aria-label="Remove destination Beta"'):
            assert marker in b
        assert "Send test" not in b
        for leaked in ("Secretive", "zzz", f'id="dest-{foreign}"', "discord.com", "example.net"):
            assert leaked not in body
        for marker in ('id="dest-kind"', 'id="dest-label"', 'id="dest-url"', "data-busy-lock"):
            assert marker in body


def test_the_viewer_sees_only_their_own_destinations():
    hn = notify_harness(verifier=TwoPeopleVerifier())
    target, stale, foreign = fixture(hn)
    body = text_of(hn.hx_get("/notify", token=OTHER_TOKEN))
    assert "Secretive" in body
    for leaked in ("Alpha", "Beta", f'id="dest-{target}"', f'id="dest-{stale}"'):
        assert leaked not in body


# ---- add -----------------------------------------------------------------------------------------------------------


def test_a_discord_create_renders_the_row_focuses_the_label_and_never_echoes_the_address(caplog):
    hn = notify_harness()
    with caplog.at_level(logging.DEBUG):
        r = hn.hx_post("/notify/destinations", add_form("discord", "  Family  ", DISCORD_URL))
    body = text_of(r)
    assert r.status_code == 200
    assert r.headers["X-App-Fragment"] == "1" and r.headers["Cache-Control"] == "no-store" and "HX-Reswap" not in r.headers
    for marker in ("Family", "discord · ken", '<p id="destinations-status" hx-swap-oob="innerHTML">',
                   'id="destinations-indicator"', DEST_ADDED_TEXT + "</p>"):
        assert marker in body
    assert DISCORD_URL not in body and URL_MARKER not in body and 'id="secret-slot"' not in body
    assert re.search(r'<input[^>]*id="dest-label"[^>]*\bautofocus\b', body)
    assert focus_targets(body) == 1
    rows = hn.db.dests
    assert len(rows) == 1 and rows[0]["label"] == "Family" and rows[0]["hint"] == "ken"
    created = hn.deps.notifs.create_in
    assert len(created) == 1 and created[0].secrets["webhook_url"] == DISCORD_URL and created[0].type == "discord"
    for path in ("/", "/notify"):
        assert URL_MARKER not in text_of(hn.get(path))
    assert URL_MARKER not in caplog.text


def test_a_webhook_create_shows_the_signing_secret_once_only_in_the_secret_slot(caplog):
    hn = notify_harness()
    set_up(hn)
    with caplog.at_level(logging.DEBUG):
        body = text_of(hn.hx_post("/notify/destinations", add_form("webhook", "Home server", WEBHOOK_URL)))
    created = hn.deps.notifs.create_in
    assert len(created) == 1 and created[0].secrets["url"] == WEBHOOK_URL and created[0].secrets["signing_secret"]
    secret = created[0].secrets["signing_secret"]
    i = body.index('<div id="secret-slot" hx-swap-oob="innerHTML">')
    main, slot = body[:i], body[i:]
    for marker in (secret, '<h2 id="secret-h" tabindex="-1" autofocus>Signing secret for Home server</h2>',
                   "Copy signing secret", f'data-copy="{secret}"', 'data-status="destinations-status"', "data-dismiss",
                   esc(WEBHOOK_SECRET_ONCE_HINT)):
        assert marker in slot
    assert secret not in main and WEBHOOK_URL not in body and URL_MARKER not in body
    assert body.count("autofocus") == 1 and focus_targets(body) == 1
    assert DEST_ADDED_TEXT in body and 'aria-expanded="false"' in body and "Show setup again" in body
    for path in ("/", "/notify", "/notify?setup=hidden"):
        assert secret not in text_of(hn.get(path))
    assert secret not in caplog.text and URL_MARKER not in caplog.text


def test_the_eleventh_destination_is_refused_with_409():
    hn = notify_harness()
    for i in range(MAX_DESTINATIONS):
        hn.db.add_dest(EMAIL, 900 + i, "discord", f"d{i}", "abc")
    r = hn.hx_post("/notify/destinations", add_form("discord", "Eleven", DISCORD_URL))
    error_fragment(r, 409, "#phone-alert", DEST_LIMIT_TEXT)
    assert not hn.deps.notifs.create_in and len(hn.db.dests) == MAX_DESTINATIONS


FIELD_CASES = {
    "private address": ("webhook", "Home", "https://10.0.0.1/x", False, True),
    "loopback": ("discord", "Home", "https://127.0.0.1/api/webhooks/1/x", False, True),
    "not discord": ("discord", "Home", "https://example.com/hook", False, True),
    "http scheme": ("webhook", "Home", "http://example.com/hook", False, True),
    "empty label": ("webhook", "   ", WEBHOOK_URL, True, False),
    "long label": ("webhook", "x" * 51, WEBHOOK_URL, True, False),
    "both bad": ("webhook", "", "nope", True, True),
    "unknown kind": ("smtp", "Home", WEBHOOK_URL, False, True),
    "missing url": ("webhook", "Home", "", False, True),
    "label with a tab": ("webhook", "a\tb", WEBHOOK_URL, True, False),
}


@pytest.mark.parametrize("name", list(FIELD_CASES))
def test_destination_field_errors_are_oob_only_and_keep_the_draft(name):
    kind, label, url, label_err, url_err = FIELD_CASES[name]
    hn = notify_harness()
    fixture(hn)
    r = hn.hx_post("/notify/destinations", add_form(kind, label, url))
    body = text_of(r)
    assert r.status_code == 422
    assert r.headers["X-App-Fragment"] == "1" and r.headers["HX-Retarget"] == "#phone-alert"
    assert r.headers["HX-Reswap"] == "innerHTML"
    assert main_part(body).strip() == ""
    for leaked in ('id="phone-alert"', 'class="alert"', "Alpha", "Beta"):
        assert leaked not in body
    assert '<div id="dest-label-msg" hx-swap-oob="innerHTML">' in body and '<div id="dest-url-msg" hx-swap-oob="innerHTML">' in body
    label_input = re.search(r'<input[^>]*id="dest-label"[^>]*>', body)
    url_input = re.search(r'<input[^>]*id="dest-url"[^>]*>', body)
    assert (label_input is not None) == label_err and (url_input is not None) == url_err
    if label_err:
        for marker in ('aria-invalid="true"', "data-focus", 'aria-describedby="dest-label-msg"'):
            assert marker in label_input.group(0)
        assert esc(DEST_LABEL_ERR_TEXT) in body
    else:
        assert 'id="dest-label-err">' + esc(DEST_LABEL_ERR_TEXT) not in body
    if url_err:
        for marker in ('aria-invalid="true"', 'aria-describedby="dest-url-msg"', f'value="{esc(url)}"'):
            assert marker in url_input.group(0)
        assert 'class="fielderr" id="dest-url-err"' in body
        assert ("data-focus" in url_input.group(0)) == (not label_err)
    assert len(re.findall(r"data-focus", body)) == 1
    assert not hn.deps.notifs.create_in and len(hn.db.dests) == 3


def test_the_field_error_sequence_restores_the_valid_container():
    hn = notify_harness()
    first = text_of(hn.hx_post("/notify/destinations", add_form("webhook", "Home", "https://10.0.0.1/x")))
    url_msg = section(first, '<div id="dest-url-msg"', "</div>")
    assert '<p class="fielderr" id="dest-url-err">' + esc(DEST_URL_INVALID_TEXT) in url_msg
    assert 'id="dest-url-hint"' not in url_msg

    second = text_of(hn.hx_post("/notify/destinations", add_form("webhook", "", WEBHOOK_URL)))
    url_msg = section(second, '<div id="dest-url-msg"', "</div></div>")
    for marker in ('id="dest-url-hint"', 'id="dest-url-hint-webhook"', esc(DEST_HINT_WEBHOOK_TEXT), esc(DEST_HINT_DISCORD_TEXT)):
        assert marker in url_msg
    assert "fielderr" not in url_msg
    assert re.search(r'id="dest-url-hint"[^>]*\bhidden\b', url_msg)
    assert not re.search(r'id="dest-url-hint-webhook"[^>]*\bhidden\b', url_msg)
    assert '<p class="fielderr" id="dest-label-err">' + esc(DEST_LABEL_ERR_TEXT) in second
    assert not re.search(r'<input[^>]*id="dest-url"', second)


@pytest.mark.parametrize(
    "message,want",
    [("url must resolve to public addresses", DEST_URL_NOT_PUBLIC_TEXT), ("bad url", DEST_URL_INVALID_TEXT)],
)
def test_a_delivery_api_address_refusal_is_a_field_error(message, want):
    hn = notify_harness()
    hn.deps.notifs.create_err = NotifsError(400, message)
    r = hn.hx_post("/notify/destinations", add_form("webhook", "Home", WEBHOOK_URL))
    body = text_of(r)
    assert r.status_code == 422
    assert esc(want) in body and 'aria-invalid="true"' in body and f'value="{esc(WEBHOOK_URL)}"' in body
    assert main_part(body).strip() == "" and not hn.db.dests


def test_destination_create_failures(caplog):
    hn = notify_harness()
    hn.deps.notifs.create_err = NotifsError(500, "")
    error_fragment(hn.hx_post("/notify/destinations", add_form("discord", "Home", DISCORD_URL)), 500, "#phone-alert",
                   NOTIFY_UNAVAILABLE_TEXT)

    hn = notify_harness(notifs=None)
    error_fragment(hn.hx_post("/notify/destinations", add_form("discord", "Home", DISCORD_URL)), 500, "#phone-alert",
                   NOTIFY_UNAVAILABLE_TEXT)

    # A local insert failing after the remote create removes the remote destination again.
    hn = notify_harness()
    hn.db.fail_insert_dest = RuntimeError("boom")
    with caplog.at_level(logging.DEBUG):
        error_fragment(hn.hx_post("/notify/destinations", add_form("discord", "Home", DISCORD_URL)), 500, "#phone-alert",
                       PHONE_INTERNAL_TEXT)
    assert hn.deps.notifs.deleted == [101]
    assert URL_MARKER not in caplog.text


def test_a_failed_orphan_cleanup_is_logged_with_the_remote_id_and_still_answers_500(caplog):
    hn = notify_harness()
    hn.db.fail_insert_dest = RuntimeError("boom")
    hn.deps.notifs.delete_err = NotifsError(502, "upstream secret detail")
    with caplog.at_level(logging.DEBUG):
        error_fragment(hn.hx_post("/notify/destinations", add_form("discord", "Home", DISCORD_URL)), 500, "#phone-alert",
                       PHONE_INTERNAL_TEXT)
    for marker in ("notify cleanup failed", "step=delete orphan destination", "status=502", "notifs_id=101"):
        assert marker in caplog.text
    assert URL_MARKER not in caplog.text and "upstream secret detail" not in caplog.text


def test_two_parallel_creates_at_nine_give_one_success_and_one_limit():
    hn = notify_harness()
    set_up(hn)
    for i in range(MAX_DESTINATIONS - 1):
        hn.db.add_dest(EMAIL, 900 + i, "discord", f"d{i}", "abc")
    codes: list[int] = []
    mu = threading.Lock()

    def add() -> None:
        client = hn.app.test_client()
        headers = form_headers(**{"HX-Request": "true", "Cf-Access-Jwt-Assertion": GOOD_TOKEN})
        r = client.post("/notify/destinations", data=urlencode(add_form("discord", "Parallel", DISCORD_URL)),
                        headers=headers, base_url=f"https://{HOST}")
        with mu:
            codes.append(r.status_code)

    threads = [threading.Thread(target=add) for _ in range(2)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(30)
    assert sorted(codes) == [200, 409]
    assert len(hn.db.dests) == MAX_DESTINATIONS and len(hn.deps.notifs.create_in) == 1


def test_a_webhook_create_with_a_failing_follow_up_read_still_shows_the_secret(caplog):
    hn = notify_harness()
    hn.db.fail_list_dests = RuntimeError("boom")
    with caplog.at_level(logging.DEBUG):
        r = hn.hx_post("/notify/destinations", add_form("webhook", "Home", WEBHOOK_URL))
    body = text_of(r)
    assert r.status_code == 200 and r.headers["HX-Reswap"] == "none" and r.headers["X-App-Fragment"] == "1"
    secret = hn.deps.notifs.create_in[0].secrets["signing_secret"]
    assert 'id="secret-slot" hx-swap-oob="innerHTML"' in body and secret in body
    assert 'id="phone-alert" role="alert" hx-swap-oob="innerHTML"' in body and esc(PHONE_REFRESH_FAILED_TEXT) in body
    assert "<ul" not in body and len(hn.db.dests) == 1 and secret not in caplog.text


# ---- another person's destination ----------------------------------------------------------------------------------


def test_another_persons_destination_is_404_everywhere_and_deletes_nothing():
    hn = notify_harness()
    target, stale, foreign = fixture(hn)
    for name, r in {
        "check": hn.hx_post(dest_path(foreign, "check")),
        "test": hn.hx_post(dest_path(foreign, "test")),
        "remove": hn.hx_post(dest_path(foreign, "remove")),
        "remove-confirm": hn.hx_get(dest_path(foreign, "remove-confirm")),
    }.items():
        body = error_fragment(r, 404, "#phone-alert", DEST_NOT_FOUND_TEXT)
        assert f'<li id="dest-{foreign}" hx-swap-oob="delete"></li>' in body, name
        assert 'data-focus-id="phone-h"' in body
        for leaked in ("Secretive", "Alpha", "Beta"):
            assert leaked not in body
    # A non-numeric, zero, negative or out-of-range id: 404 without a row to delete.
    for raw in ("abc", "0", "-3", "99999999999999999999"):
        r = hn.hx_post("/notify/destinations/" + raw + "/check")
        body = error_fragment(r, 404, "#phone-alert", DEST_NOT_FOUND_TEXT)
        assert 'hx-swap-oob="delete"' not in body and 'data-focus-id="phone-h"' in body
    assert len(hn.db.dests) == 3 and not hn.deps.notifs.deleted and not hn.deps.notifs.sends


# ---- the destination test send -------------------------------------------------------------------------------------


def test_a_rejected_destination_test_marks_the_row_stale_with_409():
    hn = notify_harness()
    target, stale, foreign = fixture(hn)
    hn.deps.notifs.send_errs = [NotifsError(422, MSG_NO_PERSONAL_DST)]
    r = hn.hx_post(dest_path(target, "test"))
    body = text_of(r)
    assert r.status_code == 409
    assert r.headers["HX-Retarget"] == "#test-status" and r.headers["HX-Reswap"] == "innerHTML"
    assert r.headers["X-App-Fragment"] == "1"
    for marker in (esc(DEST_STALE_TEXT), 'id="test-indicator"', f'<li id="dest-{target}" hx-swap-oob="true">', "stale, not used"):
        assert marker in body
    assert re.search(r"<button[^>]*\bdata-focus\b[^>]*>Check again", row_of(body, target))
    for leaked in ("Beta", "Secretive", "Send test"):
        assert leaked not in body
    assert focus_targets(body) == 1
    assert hn.db.dest(target)["stale"] is True

    before = sends(hn)
    again = hn.hx_post(dest_path(target, "test"))
    assert again.status_code == 409 and esc(DEST_STALE_TEXT) in text_of(again) and 'hx-swap-oob="true"' in text_of(again)
    assert sends(hn) == before


def test_a_rejected_test_that_finds_the_destination_gone_is_404_and_deletes_the_row():
    hn = notify_harness()
    target, stale, foreign = fixture(hn)
    hn.deps.notifs.send_errs = [NotifsError(422, MSG_NO_PERSONAL_DST)]
    hn.deps.notifs.gone = {501}
    body = error_fragment(hn.hx_post(dest_path(target, "test")), 404, "#phone-alert", DEST_NOT_FOUND_TEXT)
    assert f'<li id="dest-{target}" hx-swap-oob="delete"></li>' in body and 'data-focus-id="phone-h"' in body
    assert len(hn.db.dests) == 2


def test_a_rejected_test_that_is_still_deliverable_does_not_stale_the_row():
    hn = notify_harness()
    target, stale, foreign = fixture(hn)
    hn.deps.notifs.send_errs = [NotifsError(422, MSG_NO_PERSONAL_DST)]
    hn.deps.notifs.lookups = {501}
    error_fragment(hn.hx_post(dest_path(target, "test")), 500, "#phone-alert", NOTIFY_UNAVAILABLE_TEXT)
    assert hn.db.dest(target)["stale"] is False


def test_a_destination_test_has_a_cooldown_and_an_alternating_suffix():
    now = [5000.0]
    hn = notify_harness(clock=lambda: now[0])
    target, stale, foreign = fixture(hn)
    first = text_of(hn.hx_post(dest_path(target, "test")))
    for marker in ('<p id="test-status" hx-swap-oob="innerHTML">', 'id="test-indicator"', esc(dest_test_sent_text("Alpha")) + "</p>"):
        assert marker in first
    assert ZERO_WIDTH_SPACE not in first
    sent = hn.deps.notifs.sends[0]
    assert len(hn.deps.notifs.sends) == 1 and sent.personal_destination_ids == [501]

    second = hn.hx_post(dest_path(target, "test"))
    body = error_fragment(second, 429, "#test-status", RATE_LIMITED_TEXT)
    assert second.headers["Retry-After"] == "30"
    assert esc(RATE_LIMITED_TEXT) + ZERO_WIDTH_SPACE in body and 'id="test-indicator"' in body
    assert ZERO_WIDTH_SPACE not in text_of(hn.hx_post(dest_path(target, "test")))
    now[0] += 31
    assert hn.hx_post(dest_path(target, "test")).status_code == 200
    assert sends(hn) == 2


def test_the_cooldown_is_per_destination():
    hn = notify_harness()
    target, stale, foreign = fixture(hn)
    second = hn.db.add_dest(EMAIL, 504, "discord", "Gamma", "ggg")
    assert hn.hx_post(dest_path(target, "test")).status_code == 200
    assert hn.hx_post(dest_path(second, "test")).status_code == 200
    assert hn.hx_post(dest_path(target, "test")).status_code == 429


@pytest.mark.parametrize(
    "error,status,target_id,text",
    [
        (NotifsError(429, ""), 429, "#test-status", RATE_LIMITED_TEXT),
        (NotifsError(500, ""), 500, "#phone-alert", NOTIFY_UNAVAILABLE_TEXT),
        (NotifsError(422, "something else"), 500, "#phone-alert", NOTIFY_UNAVAILABLE_TEXT),
    ],
)
def test_destination_test_failures(error, status, target_id, text):
    hn = notify_harness()
    target, stale, foreign = fixture(hn)
    hn.deps.notifs.send_errs = [error]
    r = hn.hx_post(dest_path(target, "test"))
    error_fragment(r, status, target_id, text)
    assert "Retry-After" not in r.headers and hn.db.dest(target)["stale"] is False


def test_a_destination_test_without_a_notifier_or_with_a_failing_lookup_is_500():
    hn = notify_harness(notifs=None)
    target, stale, foreign = fixture(hn)
    error_fragment(hn.hx_post(dest_path(target, "test")), 500, "#phone-alert", NOTIFY_UNAVAILABLE_TEXT)
    hn = notify_harness()
    target, stale, foreign = fixture(hn)
    hn.deps.notifs.send_errs = [NotifsError(422, MSG_NO_PERSONAL_DST)]
    hn.deps.notifs.lookup_err = NotifsError(500, "")
    error_fragment(hn.hx_post(dest_path(target, "test")), 500, "#phone-alert", NOTIFY_UNAVAILABLE_TEXT)


# ---- check ---------------------------------------------------------------------------------------------------------


def focus_on(body: str, dest_id: int, button: str) -> bool:
    return re.search(r"<button[^>]*\bdata-focus\b[^>]*>" + button, row_of(body, dest_id)) is not None


def test_check_clears_a_stale_row_that_is_deliverable_again():
    hn = notify_harness()
    target, stale, foreign = fixture(hn)
    hn.deps.notifs.lookups = {502}
    r = hn.hx_post(dest_path(stale, "check"))
    body = text_of(r)
    assert r.status_code == 200 and esc(DEST_WORKING_TEXT) in body and "Beta" in body
    assert "stale, not used" not in body
    assert focus_on(body, stale, "Send test") and hn.db.dest(stale)["stale"] is False
    assert focus_targets(body) == 1


def test_check_on_a_still_stale_row_is_200_and_never_retargets():
    hn = notify_harness()
    target, stale, foreign = fixture(hn)
    r = hn.hx_post(dest_path(stale, "check"))
    body = text_of(r)
    assert r.status_code == 200 and esc(DEST_STILL_STALE_TEXT) in body and "stale, not used" in body
    assert focus_on(body, stale, "Check again") and hn.db.dest(stale)["stale"] is True
    assert "HX-Retarget" not in r.headers and "HX-Reswap" not in r.headers


def test_check_on_a_gone_row_deletes_it_without_calling_notifs_again():
    hn = notify_harness()
    target, stale, foreign = fixture(hn)
    hn.deps.notifs.gone = {502}
    body = text_of(hn.hx_post(dest_path(stale, "check")))
    assert esc(DEST_REMOVED_TEXT) in body and 'data-focus-id="phone-h"' in body and "Alpha" in body
    assert "Beta" not in body and "data-focus>" not in body
    assert len(hn.db.dests) == 2 and len(re.findall("data-focus", body)) == 1
    assert not hn.deps.notifs.deleted


def test_check_on_a_working_row_changes_nothing_and_asks_nobody():
    hn = notify_harness()
    target, stale, foreign = fixture(hn)
    lookups: list[int] = []
    hn.deps.notifs.on_lookup = lambda: lookups.append(1)
    body = text_of(hn.hx_post(dest_path(target, "check")))
    assert esc(DEST_ALREADY_WORKING_TEXT) in body
    assert focus_on(body, target, "Send test") and not lookups


def test_check_failures():
    hn = notify_harness()
    target, stale, foreign = fixture(hn)
    hn.deps.notifs.lookup_err = NotifsError(500, "")
    error_fragment(hn.hx_post(dest_path(stale, "check")), 500, "#phone-alert", NOTIFY_UNAVAILABLE_TEXT)

    hn = notify_harness(notifs=None)
    target, stale, foreign = fixture(hn)
    error_fragment(hn.hx_post(dest_path(stale, "check")), 500, "#phone-alert", NOTIFY_UNAVAILABLE_TEXT)

    hn = notify_harness()
    target, stale, foreign = fixture(hn)
    hn.db.fail_delete_dest = RuntimeError("boom")
    hn.deps.notifs.gone = {502}
    error_fragment(hn.hx_post(dest_path(stale, "check")), 500, "#phone-alert", PHONE_INTERNAL_TEXT)

    # A concurrent delete between the read and the write is a 404.
    hn = notify_harness()
    target, stale, foreign = fixture(hn)
    hn.deps.notifs.lookups = {502}
    hn.deps.notifs.on_lookup = lambda: hn.db.dests.remove(hn.db.dest(stale))
    error_fragment(hn.hx_post(dest_path(stale, "check")), 404, "#phone-alert", DEST_NOT_FOUND_TEXT)


# ---- remove --------------------------------------------------------------------------------------------------------


def test_the_remove_confirm_and_remove():
    hn = notify_harness()
    target, stale, foreign = fixture(hn)
    confirm = text_of(hn.hx_get(dest_path(stale, "remove-confirm")))
    for marker in ('class="alert confirm"', f'data-opener="dest-{stale}-remove"', "Remove destination Beta?",
                   esc(DEST_REMOVE_NOTE), "Yes, remove", f'hx-post="{dest_path(stale, "remove")}"',
                   'hx-target="#phone-body"', 'hx-sync="#phone-body:queue last"', 'data-alert="phone-alert"'):
        assert marker in confirm
    assert confirm.count('class="alert confirm"') == 1 and confirm.count("autofocus") == 1
    assert re.search(r"<button[^>]*data-cancel autofocus>Cancel", confirm)
    assert re.search(r"<button[^>]*data-busy-lock[^>]*>Yes, remove", confirm)

    # Both Remove buttons open the confirm in the one persistent slot, so a second replaces the first.
    page = text_of(hn.get("/"))
    for dest_id in (target, stale):
        button = re.search(rf'<button[^>]*id="dest-{dest_id}-remove"[^>]*>', page).group(0)
        for marker in ('hx-target="#confirm-slot"', 'hx-swap="innerHTML"', 'hx-sync="#confirm-slot:replace"',
                       'data-alert="phone-alert"'):
            assert marker in button
    assert page.index('id="confirm-slot"') > page.index('id="phone-body"')
    assert 'id="confirm-slot"' not in section(page, 'id="phone-body"', 'id="test-status"')

    body = text_of(hn.hx_post(dest_path(stale, "remove")))
    assert '<div id="confirm-slot" hx-swap-oob="innerHTML"></div>' in body and 'data-focus-id="phone-h"' in body
    assert "Alpha" in body and "Beta" not in body and "data-focus>" not in body
    assert hn.deps.notifs.deleted == [502] and len(hn.db.dests) == 2
    assert focus_targets(body) == 1

    # Removing it again is a 404 that deletes the (already gone) row on the page.
    error_fragment(hn.hx_post(dest_path(stale, "remove")), 404, "#phone-alert", DEST_NOT_FOUND_TEXT)


def test_remove_treats_a_remote_404_as_already_gone_and_keeps_the_row_on_other_failures():
    hn = notify_harness()
    target, stale, foreign = fixture(hn)
    hn.deps.notifs.delete_err = NotifsError(404, "")
    assert hn.hx_post(dest_path(target, "remove")).status_code == 200
    assert len(hn.db.dests) == 2

    hn = notify_harness()
    target, stale, foreign = fixture(hn)
    hn.deps.notifs.delete_err = NotifsError(500, "")
    error_fragment(hn.hx_post(dest_path(target, "remove")), 500, "#phone-alert", NOTIFY_UNAVAILABLE_TEXT)
    assert len(hn.db.dests) == 3

    hn = notify_harness()
    target, stale, foreign = fixture(hn)
    hn.db.fail_delete_dest = RuntimeError("boom")
    error_fragment(hn.hx_post(dest_path(target, "remove")), 500, "#phone-alert", PHONE_INTERNAL_TEXT)

    hn = notify_harness(notifs=None)
    target, stale, foreign = fixture(hn)
    error_fragment(hn.hx_post(dest_path(target, "remove")), 500, "#phone-alert", NOTIFY_UNAVAILABLE_TEXT)


@pytest.mark.parametrize("mutation", ["check", "remove", "create"])
def test_a_completed_mutation_with_a_failing_read_uses_the_read_failure_shape(mutation):
    hn = notify_harness()
    target, stale, foreign = fixture(hn)
    hn.db.fail_list_dests = RuntimeError("boom")
    if mutation == "check":
        hn.deps.notifs.lookups = {502}
        r = hn.hx_post(dest_path(stale, "check"))
    elif mutation == "remove":
        r = hn.hx_post(dest_path(target, "remove"))
    else:
        r = hn.hx_post("/notify/destinations", add_form("discord", "New", DISCORD_URL))
    body = text_of(r)
    assert r.status_code == 200 and r.headers["HX-Reswap"] == "none"
    assert esc(PHONE_REFRESH_FAILED_TEXT) in body
    for leaked in ("<ul", "Alpha", "Beta"):
        assert leaked not in body


# ---- htmx-only and the guard ---------------------------------------------------------------------------------------


def test_destination_posts_without_hx_request_are_refused_before_any_side_effect():
    hn = notify_harness()
    target, stale, foreign = fixture(hn)
    for path, form in [
        ("/notify/destinations", add_form("webhook", "Home", WEBHOOK_URL)),
        ("/notify/destinations", add_form("discord", "Home", DISCORD_URL)),
        (dest_path(stale, "check"), {}), (dest_path(target, "test"), {}), (dest_path(target, "remove"), {}),
    ]:
        r = hn.post_form(urlencode(form), form_headers(), path=path)
        assert r.status_code == 400 and text_of(r).strip() == "JavaScript required"
        assert "X-App-Fragment" not in r.headers and r.headers["Content-Type"].startswith("text/plain")
    notifs = hn.deps.notifs
    assert not (notifs.create_in or notifs.sends or notifs.deleted) and len(hn.db.dests) == 3
    assert not hn.db.members and hn.db.checkouts == 0 and hn.db.dest(stale)["stale"] is True
    assert hn.hx_post(dest_path(target, "test")).status_code == 200  # the cooldown was not started by the refusals


def test_destination_guard_refusals_are_text_plain_and_write_nothing():
    hn = notify_harness()
    target, stale, foreign = fixture(hn)
    cross = form_headers(**{"HX-Request": "true", "Origin": "https://evil.test", "Sec-Fetch-Site": "cross-site"})
    r = hn.post_form("", cross, path=dest_path(target, "remove"))
    assert r.status_code == 403 and "X-App-Fragment" not in r.headers
    assert len(hn.db.dests) == 3 and not hn.deps.notifs.deleted

    for chunked in (False, True):
        body = "kind=discord&label=Home&url=" + "a" * BODY_CAP
        r = hn.post_form(body, form_headers(**{"HX-Request": "true"}), path="/notify/destinations", chunked=chunked)
        assert r.status_code == 413 and r.headers["Content-Type"].startswith("text/plain")
        assert "X-App-Fragment" not in r.headers
    assert not hn.deps.notifs.create_in and len(hn.db.dests) == 3
    as_json = form_headers(**{"HX-Request": "true", "Content-Type": "application/json"})
    assert hn.post_form("{}", as_json, path="/notify/destinations").status_code == 415


# ---- markup --------------------------------------------------------------------------------------------------------


def test_the_add_form_markup():
    hn = notify_harness()
    page = text_of(hn.get("/"))
    for marker in ('class="destform"', 'method="post" action="/notify/destinations"', 'hx-post="/notify/destinations"',
                   'hx-target="#phone-body"', 'hx-swap="innerHTML"', 'hx-sync="#phone-body:queue last"',
                   'data-alert="phone-alert"', 'maxlength="2000"', 'maxlength="50"', 'aria-describedby="dest-label-msg"',
                   'aria-describedby="dest-url-msg"', '<div id="dest-label-msg">', '<div id="dest-url-msg">',
                   '<p class="fielderr" id="dest-label-err"></p>', esc(DEST_HINT_DISCORD_TEXT), esc(DEST_HINT_WEBHOOK_TEXT)):
        assert marker in page
    assert re.search(r'<button[^>]*type="submit"[^>]*data-busy-lock[^>]*>Add', page)
    assert re.search(r'id="dest-url-hint-webhook"[^>]*\bhidden\b', page)
    assert not re.search(r'id="dest-url-hint"[^>]*\bhidden\b', page)
    assert page.count("autofocus") == 0


def test_every_destination_trigger_has_the_right_sync_and_swap():
    hn = notify_harness()
    target, stale, foreign = fixture(hn)
    allp = text_of(hn.get("/")) + text_of(hn.hx_get(dest_path(target, "remove-confirm")))
    tags = re.findall(r"<[a-z]+ [^>]*\bhx-(?:get|post)=[^>]*>", allp)
    assert len(tags) == allp.count(" hx-get=\"") + allp.count(" hx-post=\"")
    seen: set[str] = set()
    for tag in tags:
        if "/notify/destinations" not in tag:
            continue
        assert 'hx-sync="' in tag and 'data-alert="phone-alert"' in tag
        if "remove-confirm" in tag:
            seen.add("confirm")
            assert 'hx-sync="#confirm-slot:replace"' in tag and 'hx-target="#confirm-slot"' in tag
            assert 'hx-swap="innerHTML"' in tag and "data-busy-lock" not in tag
        elif "/test" in tag:
            seen.add("test")
            assert 'hx-sync="#phone-body:queue last"' in tag and 'hx-swap="none"' in tag
            assert 'data-clear-status="test-status"' in tag and "data-busy-lock" not in tag and "hx-target" not in tag
        else:
            seen.add("post")
            assert 'hx-sync="#phone-body:queue last"' in tag and 'hx-target="#phone-body"' in tag
            assert 'hx-swap="innerHTML"' in tag
            if "/check" in tag or "/remove" in tag:
                assert "data-busy-lock" in tag
    assert seen == {"confirm", "test", "post"}


def test_the_destination_status_alternates_across_regions():
    hn = notify_harness()
    set_up(hn)
    first = text_of(hn.hx_post("/notify/destinations", add_form("discord", "A", DISCORD_URL)))
    assert DEST_ADDED_TEXT + "</p>" in first and 'id="destinations-indicator"' in first and ZERO_WIDTH_SPACE not in first
    second = text_of(hn.hx_post("/notify/destinations", add_form("discord", "B", DISCORD_URL)))
    assert DEST_ADDED_TEXT + ZERO_WIDTH_SPACE + "</p>" in second


def test_every_destination_response_has_at_most_one_focus_target_and_is_no_store():
    cases = {
        "discord create": lambda hn, t, s, f: hn.hx_post("/notify/destinations", add_form("discord", "N", DISCORD_URL)),
        "webhook create": lambda hn, t, s, f: hn.hx_post("/notify/destinations", add_form("webhook", "N", WEBHOOK_URL)),
        "422": lambda hn, t, s, f: hn.hx_post("/notify/destinations", add_form("webhook", "", "x")),
        "check still stale": lambda hn, t, s, f: hn.hx_post(dest_path(s, "check")),
        "check not stale": lambda hn, t, s, f: hn.hx_post(dest_path(t, "check")),
        "remove": lambda hn, t, s, f: hn.hx_post(dest_path(t, "remove")),
        "confirm": lambda hn, t, s, f: hn.hx_get(dest_path(t, "remove-confirm")),
        "test": lambda hn, t, s, f: hn.hx_post(dest_path(t, "test")),
        "404": lambda hn, t, s, f: hn.hx_post(dest_path(f, "check")),
    }
    for name, run in cases.items():
        hn = notify_harness()
        target, stale, foreign = fixture(hn)
        r = run(hn, target, stale, foreign)
        assert focus_targets(text_of(r)) <= 1, name
        assert r.headers["Cache-Control"] == "no-store", name
