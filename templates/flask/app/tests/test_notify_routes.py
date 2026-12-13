"""The phone notification routes: the flag, the method table, the htmx-only POSTs, the ntfy setup/reset/test flows and the
page shell (port of go-htmx `notify_test.go`). The destination routes are in `test_notify_destinations.py`.

The Go client-disconnect tests (`TestOneTimePasswordSurvivesAClientDisconnect` and kin) have no WSGI analogue: a Flask
handler is not cancelled when the client goes away, so there is no request context to detach from."""

import logging
import re

import pytest
from psycopg_pool import PoolTimeout

from app.notify import NOTIFY_METHODS, NOTIFY_ROUTES
from app.status import ZERO_WIDTH_SPACE
from app.views import (
    NOTIFY_UNAVAILABLE_TEXT, NTFY_NOT_SET_UP_TEXT, PHONE_INTERNAL_TEXT, PHONE_NOSCRIPT_TEXT, PHONE_REFRESH_FAILED_TEXT,
    PHONE_UNKNOWN_TEXT, RATE_LIMITED_TEXT, TEST_SENT_PHONE_TEXT,
)
from appplatform.guard import BODY_CAP
from appplatform.notifs import NotifsError, NotifsRetryable, PasswordReset, Provisioned
from appplatform.notifs_flow import MSG_NO_DEST_MATCHED
from fakes import EMAIL
from harness import (
    OTHER_EMAIL, OTHER_TOKEN, Harness, TwoPeopleVerifier, error_fragment, esc, focus_targets, form_headers,
    notify_harness, set_up, text_of,
)

# ---- the flag and the method table ---------------------------------------------------------------------------------

NOTIFY_PATHS = [
    ("GET", "/notify"), ("POST", "/notify/ntfy"), ("GET", "/notify/ntfy/reset-confirm"), ("POST", "/notify/ntfy/reset"),
    ("POST", "/notify/ntfy/test"), ("POST", "/notify/destinations"), ("GET", "/notify/destinations/1/remove-confirm"),
    ("POST", "/notify/destinations/1/check"), ("POST", "/notify/destinations/1/test"),
    ("POST", "/notify/destinations/1/remove"),
]
POST_PATHS = [path for method, path in NOTIFY_PATHS if method == "POST"]


def send(hn: Harness, method: str, path: str, *, auth: bool = True):
    headers = form_headers(**{"HX-Request": "true"}) if method == "POST" else {"HX-Request": "true"}
    return hn.open(method, path, auth=auth, headers=headers, body=b"" if method == "POST" else None)


@pytest.mark.parametrize("method,path", NOTIFY_PATHS)
def test_every_notify_path_is_401_without_identity_and_404_with_it_when_the_flag_is_off(method, path):
    hn = Harness()
    assert send(hn, method, path, auth=False).status_code == 401
    r = send(hn, method, path)
    assert r.status_code == 404
    assert "X-App-Fragment" not in r.headers
    assert not hn.deps.notifs.sends and hn.deps.notifs.provision_calls == 0


def test_the_page_has_no_phone_section_and_the_method_table_no_notify_entry_when_the_flag_is_off():
    hn = Harness()
    body = text_of(hn.get("/"))
    assert 'id="phone"' not in body and "Phone notifications" not in body
    assert not [e for e in hn.app.extensions["method_table"] if e.startswith("notify")]
    assert "test_limiter" not in hn.app.extensions


@pytest.mark.parametrize("method,path", NOTIFY_PATHS)
def test_every_notify_path_is_401_without_identity_when_the_flag_is_on(method, path):
    hn = notify_harness()
    r = send(hn, method, path, auth=False)
    assert r.status_code == 401
    assert not hn.touched_database()


def test_the_method_table_holds_exactly_the_notify_routes_when_the_flag_is_on():
    hn = notify_harness()
    table = hn.app.extensions["method_table"]
    for endpoint, methods in NOTIFY_METHODS.items():
        assert table[endpoint] == methods
    registered = {rule.endpoint: rule.rule for rule in hn.app.url_map.iter_rules() if rule.endpoint.startswith("notify")}
    assert registered == {endpoint: rule for endpoint, (rule, _methods) in NOTIFY_ROUTES.items()}


@pytest.mark.parametrize(
    "method,path,allow",
    [
        ("POST", "/notify", "GET"), ("DELETE", "/notify", "GET"), ("HEAD", "/notify", "GET"),
        ("GET", "/notify/ntfy", "POST"), ("GET", "/notify/ntfy/reset", "POST"), ("GET", "/notify/ntfy/test", "POST"),
        ("POST", "/notify/ntfy/reset-confirm", "GET"), ("GET", "/notify/destinations", "POST"),
        ("GET", "/notify/destinations/1/check", "POST"), ("GET", "/notify/destinations/1/test", "POST"),
        ("GET", "/notify/destinations/1/remove", "POST"), ("POST", "/notify/destinations/1/remove-confirm", "GET"),
        ("DELETE", "/notify/destinations/1/remove", "POST"),
    ],
)
def test_wrong_methods_are_405_with_allow(method, path, allow):
    hn = notify_harness()
    r = hn.open(method, path, headers=form_headers(**{"HX-Request": "true"}))
    assert r.status_code == 405
    assert r.headers["Allow"] == allow


# ---- htmx-only POSTs -----------------------------------------------------------------------------------------------


@pytest.mark.parametrize("path", POST_PATHS)
def test_a_post_without_hx_request_is_a_plain_400_and_writes_nothing(path):
    hn = notify_harness()
    set_up(hn)
    r = hn.post_form("kind=discord&label=Home&url=https%3A%2F%2Fexample.com", form_headers(), path=path)
    assert r.status_code == 400
    assert text_of(r).strip() == "JavaScript required"
    assert r.headers["Content-Type"].startswith("text/plain")
    assert "X-App-Fragment" not in r.headers and "HX-Retarget" not in r.headers
    notifs = hn.deps.notifs
    assert not (notifs.sends or notifs.create_in or notifs.deleted) and notifs.provision_calls == 0
    assert notifs.reset_calls == 0 and not hn.db.dests and not hn.db.members and hn.db.checkouts == 0


def test_hx_request_other_than_true_does_not_pass():
    hn = notify_harness()
    r = hn.post_form("", form_headers(**{"HX-Request": "false"}), path="/notify/ntfy")
    assert r.status_code == 400


def test_the_form_guard_refuses_before_require_hx():
    hn = notify_harness()
    cross = form_headers(**{"HX-Request": "true", "Origin": "https://evil.test", "Sec-Fetch-Site": "cross-site"})
    assert hn.post_form("", cross, path="/notify/ntfy").status_code == 403
    as_json = form_headers(**{"HX-Request": "true", "Content-Type": "application/json"})
    assert hn.post_form("{}", as_json, path="/notify/destinations").status_code == 415
    big = hn.post_form(b"text=" + b"a" * (BODY_CAP + 10), form_headers(**{"HX-Request": "true"}), path="/notify/destinations")
    assert big.status_code == 413
    # Not even the identity row is written by a refused request.
    assert hn.deps.notifs.provision_calls == 0 and not hn.db.members


# ---- the page shell ------------------------------------------------------------------------------------------------


def test_the_phone_section_renders_in_order_without_stealing_focus():
    hn = notify_harness()
    body = text_of(hn.get("/"))
    assert hn.get("/").status_code == 200
    order = ['id="phone"', 'id="phone-h"', 'id="phone-alert"', 'id="secret-slot"', 'id="phone-body"', 'id="test-status"',
             'id="destinations-status"', 'id="confirm-slot"', "<noscript>"]
    positions = [body.index(marker) for marker in order]
    assert positions == sorted(positions)
    assert esc(PHONE_NOSCRIPT_TEXT) in body
    assert "Not set up yet" in body and "Set up phone" in body
    assert body.count("autofocus") == 0


def test_every_trigger_has_hx_sync_and_a_data_alert():
    hn = notify_harness()
    set_up(hn)
    hn.db.add_dest(EMAIL, 501, "discord", "Alpha", "abc")
    page = text_of(hn.get("/")) + text_of(hn.hx_get("/notify/destinations/1/remove-confirm")) + text_of(
        hn.hx_get("/notify/ntfy/reset-confirm")
    )
    tags = re.findall(r"<[a-z]+ [^>]*\bhx-(?:get|post)=[^>]*>", page)
    assert len(tags) == page.count(" hx-get=") + page.count(" hx-post=")
    phone_tags = [t for t in tags if "/notify" in t]
    assert len(phone_tags) >= 8
    for tag in phone_tags:
        assert 'hx-sync="' in tag and 'data-alert="phone-alert"' in tag, tag


# ---- setup ---------------------------------------------------------------------------------------------------------


def test_setup_shows_the_password_once_and_a_repeat_issues_none():
    hn = notify_harness()
    r = hn.hx_post("/notify/ntfy")
    body = text_of(r)
    assert r.status_code == 200
    assert r.headers["X-App-Fragment"] == "1" and r.headers["Cache-Control"] == "no-store"
    assert "HX-Reswap" not in r.headers
    assert 'id="secret-slot" hx-swap-oob="innerHTML"' in body
    assert "Password: <span>first-pw</span>" in body
    assert 'data-copy="first-pw"' in body and 'data-status="destinations-status"' in body and "data-dismiss" in body
    assert '<h2 id="secret-h" tabindex="-1" autofocus>' in body
    assert "notifs-setup.4irl.app" in body
    assert body.count("autofocus") == 1 and focus_targets(body) == 1
    assert 'aria-expanded="false"' in body and "Show setup again" in body  # the panel's own link replaces the setup block
    assert hn.db.ntfy_users == {EMAIL: "u-1"} and hn.deps.notifs.provision_calls == 1

    again = hn.hx_post("/notify/ntfy")
    assert again.status_code == 200
    assert "first-pw" not in text_of(again) and "secret-slot" not in text_of(again)
    assert hn.deps.notifs.provision_calls == 1
    for path in ("/", "/notify", "/notify?setup=hidden"):
        assert "first-pw" not in text_of(hn.get(path))


def test_the_password_is_escaped_wherever_it_appears():
    hn = notify_harness()
    set_up(hn)
    hn.deps.notifs.reset_res = PasswordReset(user_id="", password='<b>"x"</b>')
    body = text_of(hn.hx_post("/notify/ntfy/reset"))
    assert "<b>" not in body
    assert body.count("&lt;b&gt;&#34;x&#34;&lt;/b&gt;") == 2


def test_the_setup_panel_state_on_reads():
    hn = notify_harness()
    set_up(hn)
    expanded = text_of(hn.hx_get("/notify"))
    assert 'id="ntfy-setup"' in expanded and "Hide setup" in expanded and 'aria-expanded="true"' in expanded
    assert expanded.count("autofocus") == 1 and re.search(r'id="ntfy-toggle"[^>]*\bautofocus\b', expanded)
    hidden = text_of(hn.hx_get("/notify?setup=hidden"))
    assert 'id="ntfy-setup"' not in hidden and "Show setup again" in hidden
    assert hidden.count("autofocus") == 1 and re.search(r'id="ntfy-toggle"[^>]*\bautofocus\b', hidden)
    plain = text_of(hn.hx_get("/notify?setup=x"))
    assert 'id="ntfy-setup"' in plain
    page = text_of(hn.get("/"))
    assert 'id="ntfy-setup"' in page and page.count("autofocus") == 0
    r = hn.hx_get("/notify")
    assert r.headers["X-App-Fragment"] == "1" and r.headers["Vary"] == "HX-Request" and r.headers["Cache-Control"] == "no-store"


def test_a_notify_get_without_a_notifier_still_reads():
    hn = notify_harness(notifs=None)
    set_up(hn)
    assert hn.hx_get("/notify").status_code == 200
    assert hn.get("/").status_code == 200


def test_without_a_notifier_reset_and_test_are_409_first_and_setup_is_500():
    hn = notify_harness(notifs=None)
    error_fragment(hn.hx_post("/notify/ntfy/reset"), 409, "#phone-alert", NTFY_NOT_SET_UP_TEXT)
    error_fragment(hn.hx_post("/notify/ntfy/test"), 409, "#test-status", NTFY_NOT_SET_UP_TEXT)
    error_fragment(hn.hx_get("/notify/ntfy/reset-confirm"), 409, "#phone-alert", NTFY_NOT_SET_UP_TEXT)
    error_fragment(hn.hx_post("/notify/ntfy"), 500, "#phone-alert", NOTIFY_UNAVAILABLE_TEXT)
    set_up(hn)
    error_fragment(hn.hx_post("/notify/ntfy/reset"), 500, "#phone-alert", NOTIFY_UNAVAILABLE_TEXT)
    error_fragment(hn.hx_post("/notify/ntfy/test"), 500, "#phone-alert", NOTIFY_UNAVAILABLE_TEXT)


def test_a_failing_phone_read_leaves_the_page_and_the_fragment_answers_500(caplog):
    hn = notify_harness()
    hn.db.fail_list_dests = RuntimeError("secret-detail")
    with caplog.at_level(logging.ERROR):
        page = hn.get("/")
        frag = hn.hx_get("/notify")
    assert page.status_code == 200
    body = text_of(page)
    assert re.search(r'<div id="phone-body" data-alert="phone-alert"></div>', body)
    assert f'<div id="phone-alert" role="alert"><div class="alert"><p>{esc(PHONE_UNKNOWN_TEXT)}</p></div></div>' in body
    error_fragment(frag, 500, "#phone-alert", PHONE_UNKNOWN_TEXT)
    assert "phone state read failed" in caplog.text and "secret-detail" not in caplog.text


def test_a_non_htmx_get_of_the_fragment_routes_gets_the_bare_fragment_without_retarget_headers():
    """go-htmx `writeFragment` (fragment_error.go:32): the retarget headers are for htmx only and the notify handlers never
    call `fullPageError` (only notes and tasks do, on a no-JS POST). A direct GET therefore gets the bare fragment with the
    same status, never a full page."""
    hn = notify_harness()
    hn.db.fail_list_dests = RuntimeError("boom")
    r = hn.get("/notify")
    body = text_of(r)
    assert r.status_code == 500
    assert r.headers["X-App-Fragment"] == "1" and r.headers["Vary"] == "HX-Request"
    assert "HX-Retarget" not in r.headers and "HX-Reswap" not in r.headers
    assert body == f'<div class="alert"><p>{esc(PHONE_UNKNOWN_TEXT)}</p></div>'
    hn.db.fail_list_dests = None
    set_up(hn)
    ok = hn.get("/notify")
    assert ok.status_code == 200 and ok.headers["X-App-Fragment"] == "1" and "<!DOCTYPE" not in text_of(ok)
    confirm = hn.get("/notify/ntfy/reset-confirm")
    assert confirm.status_code == 200 and "<!DOCTYPE" not in text_of(confirm)


@pytest.mark.parametrize("mutation", ["setup", "again", "reset"])
def test_a_read_failing_after_the_mutation_keeps_the_secret_and_reswaps_nothing(mutation, caplog):
    hn = notify_harness()
    if mutation != "setup":
        set_up(hn)
    hn.db.fail_list_dests = RuntimeError("boom")
    path = "/notify/ntfy/reset" if mutation == "reset" else "/notify/ntfy"
    with caplog.at_level(logging.DEBUG):
        r = hn.hx_post(path)
    body = text_of(r)
    assert "phone state read failed" in caplog.text
    assert r.status_code == 200 and r.headers["HX-Reswap"] == "none" and r.headers["X-App-Fragment"] == "1"
    assert 'id="phone-alert" role="alert" hx-swap-oob="innerHTML"' in body and esc(PHONE_REFRESH_FAILED_TEXT) in body
    assert "<ul" not in body
    shown = "first-pw" if mutation == "setup" else "reset-pw" if mutation == "reset" else ""
    if shown:
        assert shown in body
    else:
        assert "pw" not in body
    assert ('id="confirm-slot" hx-swap-oob="innerHTML"></div>' in body) == (mutation == "reset")
    assert "first-pw" not in caplog.text and "reset-pw" not in caplog.text


# ---- reset ---------------------------------------------------------------------------------------------------------


def test_reset_and_its_confirm_are_409_before_setup():
    hn = notify_harness()
    error_fragment(hn.hx_post("/notify/ntfy/reset"), 409, "#phone-alert", NTFY_NOT_SET_UP_TEXT)
    error_fragment(hn.hx_get("/notify/ntfy/reset-confirm"), 409, "#phone-alert", NTFY_NOT_SET_UP_TEXT)
    assert hn.deps.notifs.reset_calls == 0


def test_the_reset_confirm_is_an_alert_with_a_focusable_cancel():
    hn = notify_harness()
    set_up(hn)
    r = hn.hx_get("/notify/ntfy/reset-confirm")
    body = text_of(r)
    assert r.status_code == 200 and r.headers["X-App-Fragment"] == "1"
    assert body.count('class="alert confirm"') == 1 and body.count("autofocus") == 1
    assert re.search(r"<button[^>]*data-cancel autofocus>Cancel", body)
    assert re.search(r"<button[^>]*data-busy-lock[^>]*>Yes, generate", body)
    assert 'data-opener="ntfy-generate"' in body and 'hx-post="/notify/ntfy/reset"' in body
    assert 'hx-target="#phone-body"' in body and 'hx-sync="#phone-body:queue last"' in body


def test_reset_shows_the_new_password_and_clears_the_confirm():
    hn = notify_harness()
    set_up(hn)
    r = hn.hx_post("/notify/ntfy/reset")
    body = text_of(r)
    assert r.status_code == 200 and "HX-Reswap" not in r.headers
    assert "Password: <span>reset-pw</span>" in body and 'data-copy="reset-pw"' in body
    assert 'id="confirm-slot" hx-swap-oob="innerHTML"></div>' in body
    assert focus_targets(body) == 1 and hn.deps.notifs.reset_calls == 1


@pytest.mark.parametrize(
    "error,status,target,text",
    [
        (NotifsError(429, ""), 429, "#phone-alert", RATE_LIMITED_TEXT),
        (NotifsError(500, "upstream detail"), 500, "#phone-alert", NOTIFY_UNAVAILABLE_TEXT),
        (NotifsRetryable("net"), 500, "#phone-alert", NOTIFY_UNAVAILABLE_TEXT),
        (NotifsError(404, ""), 409, "#phone-alert", NTFY_NOT_SET_UP_TEXT),
    ],
)
def test_reset_failures(error, status, target, text):
    hn = notify_harness()
    set_up(hn)
    hn.deps.notifs.reset_err = error
    body = error_fragment(hn.hx_post("/notify/ntfy/reset"), status, target, text)
    assert "upstream detail" not in body


def test_reset_with_a_blank_password_is_500_never_a_blank_panel():
    hn = notify_harness()
    set_up(hn)
    hn.deps.notifs.reset_res = PasswordReset(user_id="", password="")
    body = error_fragment(hn.hx_post("/notify/ntfy/reset"), 500, "#phone-alert", NOTIFY_UNAVAILABLE_TEXT)
    assert "secret-slot" not in body


# ---- provisioning failures -----------------------------------------------------------------------------------------


def test_provision_failures_store_nothing(caplog):
    hn = notify_harness()
    hn.deps.notifs.provision_err = NotifsError(500, "upstream detail")
    with caplog.at_level(logging.ERROR):
        body = error_fragment(hn.hx_post("/notify/ntfy"), 500, "#phone-alert", NOTIFY_UNAVAILABLE_TEXT)
    assert "upstream detail" not in body and "upstream detail" not in caplog.text
    assert hn.db.ntfy_users == {}

    hn = notify_harness()
    hn.deps.notifs.provision = lambda email: Provisioned(user_id="", person_hash="", password="lost-pw")
    error_fragment(hn.hx_post("/notify/ntfy"), 500, "#phone-alert", NOTIFY_UNAVAILABLE_TEXT)
    assert hn.db.ntfy_users == {}


def test_a_store_failure_after_provision_is_500_internal_and_never_logs_the_password(caplog):
    hn = notify_harness()
    hn.db.fail_set_ntfy = RuntimeError("boom")
    with caplog.at_level(logging.DEBUG):
        body = error_fragment(hn.hx_post("/notify/ntfy"), 500, "#phone-alert", PHONE_INTERNAL_TEXT)
    assert "first-pw" not in body and "first-pw" not in caplog.text
    assert hn.db.ntfy_users == {}
    # The repeat provision returns no password and writes the missing row.
    hn.db.fail_set_ntfy = None
    again = hn.hx_post("/notify/ntfy")
    assert again.status_code == 200 and hn.db.ntfy_users == {EMAIL: "u-1"} and "first-pw" not in text_of(again)


# ---- the test send -------------------------------------------------------------------------------------------------


def test_ntfy_test_before_setup_is_409_in_the_test_status():
    hn = notify_harness()
    error_fragment(hn.hx_post("/notify/ntfy/test"), 409, "#test-status", NTFY_NOT_SET_UP_TEXT)
    assert not hn.deps.notifs.sends


def test_ntfy_test_cooldown_alternates_the_suffix_and_expires():
    now = [1000.0]
    hn = notify_harness(clock=lambda: now[0])
    set_up(hn)
    first = hn.hx_post("/notify/ntfy/test")
    body = text_of(first)
    assert first.status_code == 200
    assert '<p id="test-status" hx-swap-oob="innerHTML">' in body and 'id="test-indicator"' in body
    assert esc(TEST_SENT_PHONE_TEXT) + "</p>" in body and ZERO_WIDTH_SPACE not in body
    second = hn.hx_post("/notify/ntfy/test")
    body = error_fragment(second, 429, "#test-status", RATE_LIMITED_TEXT)
    assert second.headers["Retry-After"] == "30" and ZERO_WIDTH_SPACE in body and 'id="test-indicator"' in body
    third = hn.hx_post("/notify/ntfy/test")
    assert third.status_code == 429 and ZERO_WIDTH_SPACE not in text_of(third)
    assert len(hn.deps.notifs.sends) == 1
    now[0] += 31
    assert hn.hx_post("/notify/ntfy/test").status_code == 200
    assert len(hn.deps.notifs.sends) == 2


def test_retry_after_rounds_up_and_the_cooldown_is_per_person():
    now = [1000.0]
    hn = notify_harness(clock=lambda: now[0], verifier=TwoPeopleVerifier())
    set_up(hn)
    hn.db.ntfy_users[OTHER_EMAIL] = "u-8"
    assert hn.hx_post("/notify/ntfy/test").status_code == 200
    now[0] += 10.5
    blocked = hn.hx_post("/notify/ntfy/test")
    assert blocked.status_code == 429 and blocked.headers["Retry-After"] == "20"
    assert hn.hx_post("/notify/ntfy/test", token=OTHER_TOKEN).status_code == 200


def test_a_failed_send_still_starts_the_cooldown():
    hn = notify_harness()
    set_up(hn)
    hn.deps.notifs.send_errs = [NotifsError(500, "")]
    error_fragment(hn.hx_post("/notify/ntfy/test"), 500, "#phone-alert", NOTIFY_UNAVAILABLE_TEXT)
    assert hn.hx_post("/notify/ntfy/test").status_code == 429
    assert len(hn.deps.notifs.sends) == 1


@pytest.mark.parametrize(
    "error,status,target,text",
    [
        (NotifsError(422, MSG_NO_DEST_MATCHED), 409, "#test-status", NTFY_NOT_SET_UP_TEXT),
        (NotifsError(429, ""), 429, "#test-status", RATE_LIMITED_TEXT),
        (NotifsError(500, ""), 500, "#phone-alert", NOTIFY_UNAVAILABLE_TEXT),
    ],
)
def test_ntfy_test_failures(error, status, target, text):
    hn = notify_harness()
    set_up(hn)
    hn.deps.notifs.send_errs = [error]
    r = hn.hx_post("/notify/ntfy/test")
    error_fragment(r, status, target, text)
    assert "Retry-After" not in r.headers


def test_the_status_suffix_alternates_across_consecutive_test_replies():
    hn = notify_harness()
    set_up(hn)
    seen = [ZERO_WIDTH_SPACE in text_of(hn.hx_post("/notify/ntfy/test")) for _ in range(4)]
    assert seen == [False, True, False, True]


# ---- a pool timeout on every store-touching route ------------------------------------------------------------------

STORE_ROUTES = [
    ("GET", "/notify", 500, "#phone-alert", PHONE_UNKNOWN_TEXT, None),
    ("POST", "/notify/ntfy", 500, "#phone-alert", PHONE_INTERNAL_TEXT, None),
    ("GET", "/notify/ntfy/reset-confirm", 500, "#phone-alert", PHONE_INTERNAL_TEXT, None),
    ("POST", "/notify/ntfy/reset", 500, "#phone-alert", PHONE_INTERNAL_TEXT, None),
    ("POST", "/notify/ntfy/test", 500, "#phone-alert", PHONE_INTERNAL_TEXT, None),
    ("POST", "/notify/destinations", 500, "#phone-alert", PHONE_INTERNAL_TEXT,
     {"kind": "discord", "label": "Home", "url": "https://discord.com/api/webhooks/1/x"}),
    ("GET", "/notify/destinations/1/remove-confirm", 500, "#phone-alert", PHONE_INTERNAL_TEXT, None),
    ("POST", "/notify/destinations/1/check", 500, "#phone-alert", PHONE_INTERNAL_TEXT, None),
    ("POST", "/notify/destinations/1/test", 500, "#phone-alert", PHONE_INTERNAL_TEXT, None),
    ("POST", "/notify/destinations/1/remove", 500, "#phone-alert", PHONE_INTERNAL_TEXT, None),
]


@pytest.mark.parametrize("error", [RuntimeError("secret-detail"), PoolTimeout("no connection")])
@pytest.mark.parametrize("method,path,status,target,text,form", STORE_ROUTES)
def test_a_store_failure_on_each_phone_route_answers_the_alert_fragment(method, path, status, target, text, form, error, caplog):
    hn = notify_harness()
    set_up(hn)
    hn.db.add_dest(EMAIL, 501, "discord", "Alpha", "abc")
    hn.db.checkout_error = error
    with caplog.at_level(logging.DEBUG):
        r = hn.hx_post(path, form) if method == "POST" else hn.hx_get(path)
    body = error_fragment(r, status, target, text)
    assert "secret-detail" not in body and "secret-detail" not in caplog.text
    assert "class=" + type(error).__name__ in caplog.text  # logged by class only
    assert not hn.deps.notifs.sends and not hn.deps.notifs.create_in and not hn.deps.notifs.deleted


def test_the_full_page_survives_a_pool_timeout():
    hn = notify_harness()
    hn.db.checkout_error = PoolTimeout("no connection")
    r = hn.get("/")
    assert r.status_code == 200
    assert f'<div id="phone-alert" role="alert"><div class="alert"><p>{esc(PHONE_UNKNOWN_TEXT)}</p></div></div>' in text_of(r)


def test_every_phone_success_response_has_at_most_one_focus_target_and_is_no_store():
    hn = notify_harness()
    responses = [
        hn.hx_post("/notify/ntfy"), hn.hx_post("/notify/ntfy"), hn.hx_get("/notify"), hn.hx_get("/notify?setup=hidden"),
        hn.hx_get("/notify/ntfy/reset-confirm"), hn.hx_post("/notify/ntfy/reset"), hn.hx_post("/notify/ntfy/test"),
    ]
    for r in responses:
        assert focus_targets(text_of(r)) <= 1
        assert r.headers["Cache-Control"] == "no-store"
