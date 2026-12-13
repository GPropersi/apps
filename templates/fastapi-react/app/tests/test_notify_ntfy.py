"""Ports go-react `notify_ntfy_test.go`: ntfy setup (provision once under the per-person lock), reset and test."""

import logging
import threading

import pytest
from psycopg_pool import PoolTimeout

from api_harness import ApiHarness
from appplatform.notifs import (
    NotifsError,
    NotifsRetryable,
    NotifsUnconfigured,
    PasswordReset,
    Provisioned,
    notifs_app_id,
)
from appplatform.notifs_flow import notifs_setup_url
from fakes import EMAIL
from notify_helpers import NOTIFY_ROUTES, TEST_BODY, TEST_COOLDOWN_S, error_code, ntfy_post, notifs_harness, set_up

SETUP, RESET, TEST = "/api/notify/ntfy", "/api/notify/ntfy/reset", "/api/notify/ntfy/test"


def setup_link(user_id: str, name: str = "demo", stem: str = "demo") -> str:
    return notifs_setup_url(notifs_app_id(stem), user_id, name)


# ---- setup ------------------------------------------------------------------------------------------------------------


def test_first_provision_returns_the_password_once_and_the_repeat_returns_null():
    hn = notifs_harness()
    first = ntfy_post(hn, SETUP)
    assert first.status_code == 200
    body = first.json()
    assert body["password"] == "first-pw"
    assert body["user_id"] == "u-1"
    assert body["setup_url"] == setup_link("u-1")
    assert body["phone"] == {"ntfy": True, "destinations": 0, "stale_destinations": 0}
    assert hn.db.ntfy_users == {EMAIL: "u-1"}
    again = ntfy_post(hn, SETUP)
    assert again.status_code == 200
    assert again.json()["password"] is None and again.json()["user_id"] == "u-1"
    assert hn.notifier.provision_calls == 1  # the stored id answers the repeat without a provision


def test_setup_uses_the_normalised_email_for_the_row_and_the_notifier():
    hn = notifs_harness()
    resp = ntfy_post(hn, SETUP, as_email="  Mixed.Case@Example.TEST ")
    assert resp.status_code == 200
    assert list(hn.db.ntfy_users) == ["mixed.case@example.test"]
    assert list(hn.notifier.provisioned) == ["mixed.case@example.test"]


def test_a_hyphenated_app_name_is_verbatim_in_the_link_and_title():
    hn = notifs_harness(name="my-app", stem="myapp")
    body = ntfy_post(hn, SETUP).json()
    assert body["setup_url"] == setup_link("u-1", "my-app", "myapp")
    assert "name=my-app" in body["setup_url"]
    assert ntfy_post(hn, TEST).status_code == 200
    assert hn.notifier.sends[0].title == "my-app test notification"


def test_setup_without_a_notifier_is_notify_unavailable():
    bare = ApiHarness(notifs=True, notifier=False, name="demo", stem="demo")
    resp = ntfy_post(bare, SETUP)
    assert (resp.status_code, error_code(resp)) == (500, "notify_unavailable")
    assert bare.db.ntfy_users == {}


@pytest.mark.parametrize("err", [NotifsError(500, "boom"), NotifsRetryable("net"), NotifsUnconfigured("no key")])
def test_provision_failure_stores_nothing(err):
    hn = notifs_harness()
    hn.notifier.provision_err = err
    resp = ntfy_post(hn, SETUP)
    assert (resp.status_code, error_code(resp)) == (500, "notify_unavailable")
    assert hn.db.ntfy_users == {}


def test_provision_with_no_user_id_is_notify_unavailable_and_stores_nothing():
    hn = notifs_harness()
    hn.notifier.provision = lambda email: Provisioned(user_id="", person_hash="")
    resp = ntfy_post(hn, SETUP)
    assert (resp.status_code, error_code(resp)) == (500, "notify_unavailable")
    assert hn.db.ntfy_users == {}


def test_provision_succeeds_but_the_local_write_fails_is_internal_without_the_password_and_retry_works(caplog):
    hn = notifs_harness()
    hn.db.fail_set_ntfy = RuntimeError("write failed")
    with caplog.at_level(logging.DEBUG):
        resp = ntfy_post(hn, SETUP)
    assert (resp.status_code, error_code(resp)) == (500, "internal")
    assert "first-pw" not in resp.text and "first-pw" not in caplog.text
    assert hn.db.ntfy_users == {}
    hn.db.fail_set_ntfy = None
    retry = ntfy_post(hn, SETUP)  # the repeat provision returns no password and writes the missing row
    assert retry.status_code == 200 and retry.json()["password"] is None
    assert hn.db.ntfy_users == {EMAIL: "u-1"}
    reset = ntfy_post(hn, RESET)
    assert reset.status_code == 200 and reset.json()["password"] == "reset-pw"


def test_phone_read_failing_after_the_mutation_keeps_the_secret_and_the_row():
    hn = notifs_harness()
    hn.db.fail_counts = RuntimeError("count failed")
    resp = ntfy_post(hn, SETUP)
    assert resp.status_code == 200
    assert resp.json()["password"] == "first-pw" and "phone" not in resp.json()
    assert hn.db.ntfy_users == {EMAIL: "u-1"}


def test_logs_never_hold_secrets_urls_or_emails(caplog):
    hn = notifs_harness()
    with caplog.at_level(logging.DEBUG):
        set_up(hn)
        hn.db.fail_get_ntfy = RuntimeError(f"db text with {EMAIL} and first-pw")
        ntfy_post(hn, RESET)
        ntfy_post(hn, TEST)
        hn.db.fail_get_ntfy = None
        hn.notifier.reset_err = NotifsError(500, f"upstream says {EMAIL} reset-pw")
        ntfy_post(hn, RESET)
        hn.notifier.send_errs = [NotifsError(500, f"upstream says {EMAIL}")]
        hn.now[0] += 100
        ntfy_post(hn, TEST)
    for secret in (EMAIL, "first-pw", "reset-pw", "https://"):
        assert secret not in caplog.text, secret


def test_concurrent_first_provisions_give_one_password_and_one_provision():
    hn = notifs_harness()
    gate, entered = threading.Event(), threading.Event()
    hn.notifier.provision_gate, hn.notifier.provision_entered = gate, entered  # the fake clears them after one use
    results = []

    def call():
        results.append(ntfy_post(hn, SETUP))

    first = threading.Thread(target=call)
    first.start()
    assert entered.wait(10)  # the first call holds the per-person lock inside provision
    second = threading.Thread(target=call)
    second.start()
    second.join(0.3)
    assert second.is_alive()  # waits on the advisory lock, never provisions
    gate.set()
    first.join(10)
    second.join(10)
    assert sorted(r.status_code for r in results) == [200, 200]
    passwords = sorted(str(r.json()["password"]) for r in results)
    assert passwords == ["None", "first-pw"]
    assert hn.notifier.provision_calls == 1


# ---- reset and test preconditions -------------------------------------------------------------------------------------


@pytest.mark.parametrize("path", [RESET, TEST])
def test_reset_and_test_are_409_when_not_set_up_and_the_409_does_not_start_the_cooldown(path):
    hn = notifs_harness()
    resp = ntfy_post(hn, path)
    assert (resp.status_code, error_code(resp)) == (409, "ntfy_not_set_up")
    assert hn.notifier.reset_calls == 0 and hn.notifier.sends == []
    if path == TEST:
        set_up(hn)
        assert ntfy_post(hn, TEST).status_code == 200  # no cooldown was started by the 409


def test_reset_returns_a_new_password_and_the_setup_link():
    hn = notifs_harness()
    set_up(hn)
    resp = ntfy_post(hn, RESET)
    assert resp.status_code == 200
    body = resp.json()
    assert body["password"] == "reset-pw" and body["setup_url"] == setup_link("u-1")
    assert body["phone"]["ntfy"] is True


def test_reset_prefers_the_user_id_the_hub_answers_with():
    hn = notifs_harness()
    set_up(hn)
    hn.notifier.reset_res = PasswordReset(user_id="hub-id", password="reset-pw")
    assert ntfy_post(hn, RESET).json()["setup_url"] == setup_link("hub-id")


RESET_ERRORS = [
    ("404 is not set up", NotifsError(404, "no such user"), 409, "ntfy_not_set_up"),
    ("429 is rate limited", NotifsError(429, "slow down"), 429, "rate_limited"),
    ("other hub error", NotifsError(500, "boom"), 500, "notify_unavailable"),
    ("retryable", NotifsRetryable("net"), 500, "notify_unavailable"),
    ("unconfigured", NotifsUnconfigured("no key"), 500, "notify_unavailable"),
]


@pytest.mark.parametrize(("name", "err", "status", "code"), RESET_ERRORS, ids=[c[0] for c in RESET_ERRORS])
def test_reset_error_mapping(name, err, status, code):
    hn = notifs_harness()
    set_up(hn)
    hn.notifier.reset_err = err
    resp = ntfy_post(hn, RESET)
    assert (resp.status_code, error_code(resp)) == (status, code)
    assert "Retry-After" not in resp.headers


def test_reset_with_an_empty_password_is_500_never_a_blank_password():
    hn = notifs_harness()
    set_up(hn)
    hn.notifier.reset_res = PasswordReset(user_id="", password="")
    resp = ntfy_post(hn, RESET)
    assert (resp.status_code, error_code(resp)) == (500, "notify_unavailable")


def test_reset_and_test_with_no_notifier_are_notify_unavailable():
    hn = ApiHarness(notifs=True, notifier=False, name="demo", stem="demo")
    hn.db.ntfy_users[EMAIL] = "u-1"
    for path in (RESET, TEST):
        assert error_code(ntfy_post(hn, path)) == "notify_unavailable"
    assert hn.db.ntfy_users == {EMAIL: "u-1"}


# ---- test send --------------------------------------------------------------------------------------------------------


def test_test_sends_and_answers_the_phone_state():
    hn = notifs_harness()
    set_up(hn)
    resp = ntfy_post(hn, TEST)
    assert resp.status_code == 200
    assert resp.json() == {"phone": {"ntfy": True, "destinations": 0, "stale_destinations": 0}}
    (sent,) = hn.notifier.sends
    assert (sent.recipient, sent.via, sent.title, sent.body) == (EMAIL, "ntfy", "demo test notification", TEST_BODY)
    assert sent.channel == "all" and sent.personal_destination_ids is None


def test_cooldown_is_429_with_retry_after_and_a_failed_send_counts():
    hn = notifs_harness()
    set_up(hn)
    hn.notifier.send_errs = [NotifsError(500, "boom")]
    first = ntfy_post(hn, TEST)
    assert (first.status_code, error_code(first)) == (500, "notify_unavailable")
    second = ntfy_post(hn, TEST)  # the failed send counted
    assert (second.status_code, error_code(second)) == (429, "rate_limited")
    assert second.headers["Retry-After"] == str(TEST_COOLDOWN_S)
    hn.now[0] += 10
    third = ntfy_post(hn, TEST)
    assert third.status_code == 429 and third.headers["Retry-After"] == "20"
    assert len(hn.notifier.sends) == 1
    hn.now[0] += 20
    assert ntfy_post(hn, TEST).status_code == 200


def test_cooldowns_are_independent_per_person():
    hn = notifs_harness()
    set_up(hn)
    ntfy_post(hn, SETUP, as_email="other@example.test")
    assert ntfy_post(hn, TEST).status_code == 200
    assert ntfy_post(hn, TEST, as_email="other@example.test").status_code == 200
    assert ntfy_post(hn, TEST).status_code == 429


def test_idempotency_keys_are_unique_per_click_and_never_carry_the_email():
    hn = notifs_harness()
    set_up(hn)
    ntfy_post(hn, TEST)
    hn.now[0] += 31
    ntfy_post(hn, TEST)
    keys = [m.idempotency_key for m in hn.notifier.sends]
    assert len(set(keys)) == 2
    for key in keys:
        assert key.startswith("test-ntfy-") and EMAIL not in key and "example" not in key


TEST_ERRORS = [
    ("no destination matched is not set up", NotifsError(422, "no destination matched"), 409, "ntfy_not_set_up"),
    ("429", NotifsError(429, "slow"), 429, "rate_limited"),
    ("other 422", NotifsError(422, "bad request"), 500, "notify_unavailable"),
    ("409", NotifsError(409, "conflict"), 500, "notify_unavailable"),
    ("500", NotifsError(500, "boom"), 500, "notify_unavailable"),
    ("retryable", NotifsRetryable("net"), 500, "notify_unavailable"),
    ("unconfigured", NotifsUnconfigured("no key"), 500, "notify_unavailable"),
]


@pytest.mark.parametrize(("name", "err", "status", "code"), TEST_ERRORS, ids=[c[0] for c in TEST_ERRORS])
def test_test_error_mapping(name, err, status, code):
    hn = notifs_harness()
    set_up(hn)
    hn.notifier.send_errs = [err]
    resp = ntfy_post(hn, TEST)
    assert (resp.status_code, error_code(resp)) == (status, code)


def test_a_missing_publisher_is_minted_once_and_the_send_retried():
    hn = notifs_harness()
    set_up(hn)
    hn.notifier.send_errs = [NotifsError(422, "app has no ntfy publisher"), None]
    assert ntfy_post(hn, TEST).status_code == 200
    assert hn.notifier.ensure_calls == 1 and len(hn.notifier.sends) == 2
    assert hn.notifier.sends[0].idempotency_key == hn.notifier.sends[1].idempotency_key


def test_a_precondition_read_failure_is_500_internal_and_starts_no_cooldown():
    hn = notifs_harness()
    set_up(hn)
    hn.db.fail_get_ntfy = RuntimeError("read failed")
    for path in (RESET, TEST):
        resp = ntfy_post(hn, path)
        assert (resp.status_code, error_code(resp)) == (500, "internal")
    hn.db.fail_get_ntfy = None
    assert hn.notifier.reset_calls == 0 and hn.notifier.sends == []
    assert ntfy_post(hn, TEST).status_code == 200


# ---- PoolTimeout on every store-touching route ------------------------------------------------------------------------


@pytest.mark.parametrize(("method", "path"), NOTIFY_ROUTES)
def test_a_pool_timeout_is_500_internal_on_every_notify_route(method, path):
    hn = notifs_harness()
    hn.db.checkout_error = PoolTimeout("couldn't get a connection after 5.00 sec")
    body = '{"kind":"discord","label":"x","url":"https://discord.com/api/webhooks/1/t"}'
    resp = hn.do(method, path, content=body, headers={"Content-Type": "application/json"})
    assert (resp.status_code, error_code(resp)) == (500, "internal")
    assert hn.notifier.provision_calls == 0 and hn.notifier.create_in == [] and hn.notifier.sends == []
