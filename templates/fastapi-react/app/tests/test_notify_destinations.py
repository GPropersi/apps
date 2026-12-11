"""Ports go-react `notify_destinations_test.go`: personal Discord and webhook destinations (create, list, check, test,
delete), the cap, the stale logic and the cleanup of a remote destination that was never stored."""

import base64
import json
import logging
import re
import threading

import pytest

from api_harness import ApiHarness
from appplatform.notifs import NotifsError, NotifsRetryable, NotifsUnconfigured
from fakes import EMAIL
from notify_helpers import (
    JSON_HEADERS,
    TEST_BODY,
    TEST_COOLDOWN_S,
    add_dest,
    delete,
    dest_create,
    dest_path,
    discord_url,
    error_code,
    hook_url,
    ntfy_post,
    notifs_harness,
    private_url,
    set_up,
)

LIST = "/api/notify/destinations"
OTHER = "other@example.test"
REJECTED = NotifsError(422, "personal destination not available for recipient")
SECRET_RE = re.compile(r"^[A-Za-z0-9_-]{43}$")  # 32 random bytes, urlsafe base64 without padding


def count_lookups(hn: ApiHarness) -> list[int]:
    calls: list[int] = []
    hn.notifier.on_lookup = lambda: calls.append(1)
    return calls


def post(hn: ApiHarness, dest_id: int, suffix: str, **kw):
    return ntfy_post(hn, dest_path(dest_id, suffix), **kw)


# ---- create -----------------------------------------------------------------------------------------------------------


def test_create_webhook_returns_the_signing_secret_once_and_discord_does_not():
    hn = notifs_harness()
    hook = dest_create(hn, "webhook", "  My hook  ", hook_url())
    assert hook.status_code == 201
    body = hook.json()
    assert SECRET_RE.match(body["signing_secret"])
    assert body["destination"] == {"id": 1, "kind": "webhook", "label": "My hook", "hint": "xyz", "stale": False}
    assert body["phone"] == {"ntfy": False, "destinations": 1, "stale_destinations": 0}
    assert len(base64.urlsafe_b64decode(body["signing_secret"] + "=")) == 32
    (sent,) = hn.notifier.create_in
    assert (sent.type, sent.label) == ("webhook", "My hook")
    assert sent.secrets == {"url": hook_url(), "signing_secret": body["signing_secret"]}

    discord = dest_create(hn, "discord", "Chat", discord_url())
    assert discord.status_code == 201
    assert "signing_secret" not in discord.json()
    assert discord.json()["destination"]["hint"] == "ABC"
    assert hn.notifier.create_in[1].secrets == {"webhook_url": discord_url()}
    assert hn.db.dest(2)["notifs_id"] == 102  # the hub id is stored, the url is not
    assert all(discord_url() not in json.dumps(d) and hook_url() not in json.dumps(d) for d in hn.db.dests)


def test_a_secret_is_new_per_webhook_and_never_leaks_into_later_responses_or_logs(caplog):
    hn = notifs_harness()
    with caplog.at_level(logging.DEBUG):
        first = dest_create(hn, "webhook", "a", hook_url()).json()["signing_secret"]
        second = dest_create(hn, "webhook", "b", hook_url()).json()["signing_secret"]
        later = [hn.do("GET", LIST), hn.do("GET", "/api/me"), post(hn, 1, "/check"), post(hn, 2, "/test")]
    assert first != second
    for resp in later:
        assert first not in resp.text and second not in resp.text
        assert hook_url() not in resp.text and "sekret" not in resp.text
    assert first not in caplog.text and second not in caplog.text and "sekret" not in caplog.text


BAD_CREATE = [
    ("empty label", {"kind": "discord", "label": "", "url": discord_url()}, "invalid_label"),
    ("blank label", {"kind": "discord", "label": " \t ", "url": discord_url()}, "invalid_label"),
    ("long label", {"kind": "discord", "label": "x" * 1000, "url": discord_url()}, "invalid_label"),
    ("control char in label", {"kind": "discord", "label": "a\u0007b", "url": discord_url()}, "invalid_label"),
    ("private ip", {"kind": "webhook", "label": "x", "url": private_url()}, "invalid_url"),
    ("http", {"kind": "webhook", "label": "x", "url": "http://hooks.example.test/x"}, "invalid_url"),
    ("not a discord host", {"kind": "discord", "label": "x", "url": hook_url()}, "invalid_url"),
    ("unknown kind", {"kind": "slack", "label": "x", "url": hook_url()}, "invalid_url"),
    ("missing kind", {"label": "x", "url": hook_url()}, "invalid_url"),
    ("userinfo", {"kind": "webhook", "label": "x", "url": "https://user:pw@hooks.example.test/x"}, "invalid_url"),
    ("number for label", {"kind": "webhook", "label": 5, "url": hook_url()}, "invalid_url"),
    ("missing url", {"kind": "webhook", "label": "x"}, "invalid_url"),
]


@pytest.mark.parametrize(("name", "doc", "code"), BAD_CREATE, ids=[c[0] for c in BAD_CREATE])
def test_create_rejects_bad_input_without_a_remote_call_or_a_row(name, doc, code):
    hn = notifs_harness()
    resp = hn.post_json(LIST, json.dumps(doc))
    assert (resp.status_code, error_code(resp)) == (400, code)
    assert hn.notifier.create_in == [] and hn.db.dests == []


@pytest.mark.parametrize("body", ["{not json", "", "[]", "null", '"x"', "5", b"\xff\xfe", "[" * 3000])
def test_create_rejects_a_malformed_body_as_invalid_url(body):
    hn = notifs_harness()
    resp = hn.post_json(LIST, body)
    assert (resp.status_code, error_code(resp)) == (400, "invalid_url")
    assert hn.notifier.create_in == [] and hn.db.dests == []


def test_phone_read_failing_after_check_test_and_delete_keeps_the_2xx(caplog):
    hn = notifs_harness()
    dest_id = add_dest(hn)
    other = add_dest(hn)
    hn.db.fail_counts = RuntimeError("count failed")
    with caplog.at_level(logging.INFO):
        for resp in (post(hn, dest_id, "/check"), post(hn, dest_id, "/test"), delete(hn, dest_path(other))):
            assert resp.status_code == 200 and "phone" not in resp.json()
    assert "phone state read failed" in caplog.text and EMAIL not in caplog.text
    assert [d["id"] for d in hn.db.dests] == [dest_id]


def test_concurrent_adds_and_removes_for_one_person_serialise_under_the_cap():
    hn = notifs_harness()
    ids = [add_dest(hn) for _ in range(5)]
    statuses: list[int] = []

    def add():
        statuses.append(dest_create(hn, "discord", "x", discord_url()).status_code)

    def remove(dest_id: int):
        statuses.append(delete(hn, dest_path(dest_id)).status_code)

    threads = [threading.Thread(target=add) for _ in range(8)] + [
        threading.Thread(target=remove, args=(i,)) for i in ids
    ]
    for t in threads:
        t.start()
    for t in threads:
        t.join(30)
    assert len(statuses) == 13 and set(statuses) <= {200, 201, 409}
    assert len(hn.db.dests) <= 10
    assert len(hn.db.dests) == 5 + statuses.count(201) - 5


def test_a_surrogate_in_the_label_becomes_the_replacement_character():
    hn = notifs_harness()
    resp = hn.post_json(LIST, '{"kind":"webhook","label":"a\\ud800b","url":"' + hook_url() + '"}')
    assert resp.status_code == 201
    assert resp.json()["destination"]["label"] == "a�b"


CREATE_ERRORS = [
    ("public rule", NotifsError(400, "url must resolve to public addresses"), 400, "url_not_public"),
    ("other 400", NotifsError(400, "bad url"), 400, "invalid_url"),
    ("503", NotifsError(503, "down"), 500, "notify_unavailable"),
    ("401", NotifsError(401, "no"), 500, "notify_unavailable"),
    ("transport", NotifsRetryable("net"), 500, "notify_unavailable"),
    ("unconfigured", NotifsUnconfigured("no key"), 500, "notify_unavailable"),
]


@pytest.mark.parametrize(("name", "err", "status", "code"), CREATE_ERRORS, ids=[c[0] for c in CREATE_ERRORS])
def test_create_maps_the_delivery_api_error_and_stores_nothing(name, err, status, code):
    hn = notifs_harness()
    hn.notifier.create_err = err
    resp = dest_create(hn, "webhook", "x", hook_url())
    assert (resp.status_code, error_code(resp)) == (status, code)
    assert hn.db.dests == [] and hn.notifier.deleted == []


def test_create_without_a_notifier_is_notify_unavailable():
    hn = ApiHarness(notifs=True, notifier=False, name="demo", stem="demo")
    resp = dest_create(hn, "discord", "x", discord_url())
    assert (resp.status_code, error_code(resp)) == (500, "notify_unavailable")
    assert hn.db.dests == []


def test_the_eleventh_destination_is_409_and_the_cap_is_per_person():
    hn = notifs_harness()
    for _ in range(10):
        add_dest(hn)
    over = dest_create(hn, "discord", "x", discord_url())
    assert (over.status_code, error_code(over)) == (409, "too_many_destinations")
    assert len(hn.notifier.create_in) == 10  # nothing was created remotely for the refused one
    other = dest_create(hn, "discord", "x", discord_url(), as_email=OTHER)
    assert other.status_code == 201
    assert hn.do("GET", "/api/me").json()["phone"]["destinations"] == 10


def test_twelve_concurrent_adds_leave_exactly_ten():
    hn = notifs_harness()
    statuses: list[int] = []

    def add():
        statuses.append(dest_create(hn, "discord", "x", discord_url()).status_code)

    threads = [threading.Thread(target=add) for _ in range(12)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(30)
    assert sorted(statuses) == [201] * 10 + [409] * 2
    assert len([d for d in hn.db.dests if d["email"] == EMAIL]) == 10
    assert len(hn.notifier.create_in) == 10


def test_a_failed_insert_deletes_the_remote_destination():
    hn = notifs_harness()
    hn.db.fail_insert_dest = RuntimeError("insert failed")
    resp = dest_create(hn, "discord", "x", discord_url())
    assert (resp.status_code, error_code(resp)) == (500, "internal")
    assert hn.notifier.deleted == [101] and hn.db.dests == []


def test_a_cleanup_failure_is_still_500_internal_and_logs_without_secrets(caplog):
    hn = notifs_harness()
    hn.db.fail_insert_dest = RuntimeError(f"insert failed for {EMAIL}")
    hn.notifier.delete_err = NotifsError(500, f"upstream {EMAIL} {discord_url()}")
    with caplog.at_level(logging.DEBUG):
        resp = dest_create(hn, "webhook", "x", hook_url())
    assert (resp.status_code, error_code(resp)) == (500, "internal")
    assert "notify cleanup failed" in caplog.text
    secret = hn.notifier.create_in[0].secrets["signing_secret"]
    for leak in (EMAIL, discord_url(), hook_url(), "sekret", secret):
        assert leak not in caplog.text and leak not in resp.text


def test_phone_read_failing_after_a_create_keeps_the_201():
    hn = notifs_harness()
    hn.db.fail_counts = RuntimeError("count failed")
    resp = dest_create(hn, "webhook", "x", hook_url())
    assert resp.status_code == 201
    assert "phone" not in resp.json() and resp.json()["signing_secret"]
    assert len(hn.db.dests) == 1


# ---- list -------------------------------------------------------------------------------------------------------------


def test_list_is_own_only_with_no_urls_and_an_empty_list_is_an_array():
    hn = notifs_harness()
    empty = hn.do("GET", LIST)
    assert empty.status_code == 200 and empty.text == '{"destinations":[]}'
    mine = add_dest(hn)
    hn.db.add_dest(OTHER, 7, label="theirs")
    resp = hn.do("GET", LIST)
    assert resp.json() == {"destinations": [{"id": mine, "kind": "discord", "label": "mine", "hint": "ABC", "stale": False}]}
    assert "discord.com" not in resp.text and "tokenABC" not in resp.text
    assert hn.do("GET", LIST, as_email="  OTHER@example.test").json()["destinations"][0]["label"] == "theirs"


def test_list_store_failure_is_500_internal():
    hn = notifs_harness()
    hn.db.checkout_error = RuntimeError("down")
    resp = hn.do("GET", LIST)
    assert (resp.status_code, error_code(resp)) == (500, "internal")


# ---- check ------------------------------------------------------------------------------------------------------------


def test_check_of_a_non_stale_row_makes_no_remote_call():
    hn = notifs_harness()
    dest_id = add_dest(hn)
    lookups = count_lookups(hn)
    resp = post(hn, dest_id, "/check")
    assert resp.status_code == 200
    assert resp.json()["destination"] == {"id": dest_id, "kind": "discord", "label": "mine", "hint": "ABC", "stale": False}
    assert "gone" not in resp.json() and lookups == []


def test_check_clears_stale_only_when_deliverable():
    hn = notifs_harness()
    dest_id = add_dest(hn)
    hn.db.dest(dest_id)["stale"] = True
    still = post(hn, dest_id, "/check")  # not deliverable yet: stays stale and still answers 200
    assert still.status_code == 200 and still.json()["destination"]["stale"] is True
    assert still.json()["phone"]["stale_destinations"] == 1
    assert hn.db.dest(dest_id)["stale"] is True
    hn.notifier.lookups.add(hn.db.dest(dest_id)["notifs_id"])
    healed = post(hn, dest_id, "/check")
    assert healed.json()["destination"]["stale"] is False and healed.json()["phone"]["stale_destinations"] == 0
    assert hn.db.dest(dest_id)["stale"] is False


def test_check_lookup_error_is_notify_unavailable_and_keeps_the_row_stale():
    hn = notifs_harness()
    dest_id = add_dest(hn)
    hn.db.dest(dest_id)["stale"] = True
    hn.notifier.lookup_err = NotifsError(500, "boom")
    resp = post(hn, dest_id, "/check")
    assert (resp.status_code, error_code(resp)) == (500, "notify_unavailable")
    assert hn.db.dest(dest_id)["stale"] is True


def test_check_with_no_notifier_on_a_stale_row_is_notify_unavailable():
    hn = ApiHarness(notifs=True, notifier=False, name="demo", stem="demo")
    dest_id = hn.db.add_dest(EMAIL, 5)
    hn.db.dest(dest_id)["stale"] = True
    assert error_code(post(hn, dest_id, "/check")) == "notify_unavailable"
    hn.db.dest(dest_id)["stale"] = False
    assert post(hn, dest_id, "/check").status_code == 200  # a non-stale row needs no notifier


def test_check_of_a_gone_destination_deletes_the_row_and_answers_gone():
    hn = notifs_harness()
    dest_id = add_dest(hn)
    hn.db.dest(dest_id)["stale"] = True
    hn.notifier.gone.add(hn.db.dest(dest_id)["notifs_id"])
    resp = post(hn, dest_id, "/check")
    assert resp.status_code == 200 and resp.json()["gone"] is True
    assert hn.db.dests == [] and resp.json()["phone"]["destinations"] == 0


def test_check_deleted_concurrently_is_404():
    hn = notifs_harness()
    dest_id = add_dest(hn)
    row = hn.db.dest(dest_id)
    row["stale"] = True
    hn.notifier.gone.add(row["notifs_id"])
    hn.notifier.on_lookup = lambda: hn.db.dests.remove(row)  # deleted between the read and the delete
    resp = post(hn, dest_id, "/check")
    assert (resp.status_code, error_code(resp)) == (404, "not_found")


def test_check_clearing_stale_on_a_concurrently_deleted_row_is_404():
    hn = notifs_harness()
    dest_id = add_dest(hn)
    row = hn.db.dest(dest_id)
    row["stale"] = True
    hn.notifier.lookups.add(row["notifs_id"])
    hn.notifier.on_lookup = lambda: hn.db.dests.remove(row)
    assert error_code(post(hn, dest_id, "/check")) == "not_found"


# ---- delete -----------------------------------------------------------------------------------------------------------


def test_delete_removes_the_remote_destination_then_the_local_row():
    hn = notifs_harness()
    dest_id = add_dest(hn)
    notifs_id = hn.db.dest(dest_id)["notifs_id"]
    resp = delete(hn, dest_path(dest_id))
    assert resp.status_code == 200
    assert resp.json() == {"phone": {"ntfy": False, "destinations": 0, "stale_destinations": 0}}
    assert hn.notifier.deleted == [notifs_id] and hn.db.dests == []


def test_delete_when_the_hub_already_lost_it_removes_the_local_row():
    hn = notifs_harness()
    dest_id = add_dest(hn)
    hn.notifier.delete_err = NotifsError(404, "no such destination")
    resp = delete(hn, dest_path(dest_id))
    assert resp.status_code == 200
    assert hn.db.dests == []


@pytest.mark.parametrize("err", [NotifsError(500, "boom"), NotifsError(429, "slow"), NotifsRetryable("net")])
def test_a_failed_remote_delete_keeps_the_row_so_the_person_can_retry(err):
    hn = notifs_harness()
    dest_id = add_dest(hn)
    hn.notifier.delete_err = err
    resp = delete(hn, dest_path(dest_id))
    assert (resp.status_code, error_code(resp)) == (500, "notify_unavailable")
    assert len(hn.db.dests) == 1
    hn.notifier.delete_err = None
    assert delete(hn, dest_path(dest_id)).status_code == 200 and hn.db.dests == []


def test_a_failed_local_delete_after_the_remote_one_is_500_and_the_retry_succeeds():
    hn = notifs_harness()
    dest_id = add_dest(hn)
    hn.db.fail_delete_dest = RuntimeError("delete failed")
    resp = delete(hn, dest_path(dest_id))
    assert (resp.status_code, error_code(resp)) == (500, "internal")
    assert hn.notifier.deleted == [hn.db.dest(dest_id)["notifs_id"]] and len(hn.db.dests) == 1
    hn.db.fail_delete_dest = None
    hn.notifier.delete_err = NotifsError(404, "already gone")  # the remote one is gone: the retry still succeeds
    assert delete(hn, dest_path(dest_id)).status_code == 200 and hn.db.dests == []


def test_delete_with_no_notifier_keeps_the_row():
    hn = ApiHarness(notifs=True, notifier=False, name="demo", stem="demo")
    dest_id = hn.db.add_dest(EMAIL, 5)
    assert error_code(delete(hn, dest_path(dest_id))) == "notify_unavailable"
    assert len(hn.db.dests) == 1


# ---- ownership and ids ------------------------------------------------------------------------------------------------


ID_ROUTES = [("POST", "/check"), ("POST", "/test"), ("DELETE", "")]


@pytest.mark.parametrize(("method", "suffix"), ID_ROUTES)
def test_a_foreign_destination_is_404_never_403_and_nothing_is_touched(method, suffix):
    hn = notifs_harness()
    theirs = hn.db.add_dest(OTHER, 7)
    hn.db.dest(theirs)["stale"] = True
    lookups = count_lookups(hn)
    resp = hn.do(method, dest_path(theirs, suffix), content="{}", headers=JSON_HEADERS)
    assert (resp.status_code, error_code(resp)) == (404, "not_found")
    assert hn.notifier.deleted == [] and hn.notifier.sends == [] and lookups == []
    assert hn.db.dest(theirs)["stale"] is True


@pytest.mark.parametrize(("method", "suffix"), ID_ROUTES)
@pytest.mark.parametrize("raw", ["abc", "0", "-1", "1.5", "99999999999999999999", "1e2", "999", "9" * 5000])
def test_a_non_numeric_out_of_range_or_missing_id_is_404(method, suffix, raw):
    hn = notifs_harness()
    add_dest(hn)
    resp = hn.do(method, dest_path(raw, suffix), content="{}", headers=JSON_HEADERS)
    assert (resp.status_code, error_code(resp)) == (404, "not_found")
    assert len(hn.db.dests) == 1 and hn.notifier.deleted == []


def test_a_plus_signed_id_parses_like_go_parseint():
    hn = notifs_harness()
    dest_id = add_dest(hn)
    assert post(hn, f"+{dest_id}", "/check").status_code == 200


# ---- destination test send --------------------------------------------------------------------------------------------


def test_destination_test_sends_to_the_personal_id_and_starts_the_cooldown():
    hn = notifs_harness()
    dest_id = add_dest(hn)
    resp = post(hn, dest_id, "/test")
    assert resp.status_code == 200
    assert resp.json() == {"phone": {"ntfy": False, "destinations": 1, "stale_destinations": 0}}
    (sent,) = hn.notifier.sends
    assert sent.personal_destination_ids == [hn.db.dest(dest_id)["notifs_id"]] and sent.via == "personal"
    assert (sent.recipient, sent.title, sent.body, sent.channel) == (EMAIL, "demo test notification", TEST_BODY, "all")
    assert sent.idempotency_key.startswith(f"test-dst-{dest_id}-") and EMAIL not in sent.idempotency_key
    again = post(hn, dest_id, "/test")
    assert (again.status_code, error_code(again)) == (429, "rate_limited")
    assert again.headers["Retry-After"] == str(TEST_COOLDOWN_S)
    other = add_dest(hn)
    assert post(hn, other, "/test").status_code == 200  # the cooldown is per destination
    hn.now[0] += TEST_COOLDOWN_S
    assert post(hn, dest_id, "/test").status_code == 200


def test_a_stale_row_is_409_without_a_send_or_a_cooldown():
    hn = notifs_harness()
    dest_id = add_dest(hn)
    hn.db.dest(dest_id)["stale"] = True
    resp = post(hn, dest_id, "/test")
    assert (resp.status_code, error_code(resp)) == (409, "destination_stale")
    assert hn.notifier.sends == []
    hn.db.dest(dest_id)["stale"] = False
    assert post(hn, dest_id, "/test").status_code == 200  # the 409 started no cooldown


def test_rejected_and_undeliverable_marks_the_row_stale():
    hn = notifs_harness()
    dest_id = add_dest(hn)
    hn.notifier.send_errs = [REJECTED]
    resp = post(hn, dest_id, "/test")
    assert (resp.status_code, error_code(resp)) == (409, "destination_stale")
    assert hn.db.dest(dest_id)["stale"] is True


def test_rejected_and_gone_deletes_the_row_and_answers_404():
    hn = notifs_harness()
    dest_id = add_dest(hn)
    hn.notifier.gone.add(hn.db.dest(dest_id)["notifs_id"])
    hn.notifier.send_errs = [REJECTED]
    resp = post(hn, dest_id, "/test")
    assert (resp.status_code, error_code(resp)) == (404, "not_found")
    assert hn.db.dests == []


def test_rejected_with_a_lookup_error_never_deletes_or_stales():
    hn = notifs_harness()
    dest_id = add_dest(hn)
    hn.notifier.lookup_err = NotifsError(500, "boom")
    hn.notifier.send_errs = [REJECTED]
    resp = post(hn, dest_id, "/test")
    assert (resp.status_code, error_code(resp)) == (500, "notify_unavailable")
    assert len(hn.db.dests) == 1 and hn.db.dest(dest_id)["stale"] is False


def test_rejected_but_deliverable_is_500_and_not_stale():
    hn = notifs_harness()
    dest_id = add_dest(hn)
    hn.notifier.lookups.add(hn.db.dest(dest_id)["notifs_id"])
    hn.notifier.send_errs = [REJECTED]
    resp = post(hn, dest_id, "/test")
    assert (resp.status_code, error_code(resp)) == (500, "notify_unavailable")
    assert hn.db.dest(dest_id)["stale"] is False


OTHER_FAILURES = [
    ("other 422", NotifsError(422, "invalid body")),
    ("409", NotifsError(409, "idempotency conflict")),
    ("500", NotifsError(500, "boom")),
    ("retryable", NotifsRetryable("net")),
    ("unconfigured", NotifsUnconfigured("no key")),
]


@pytest.mark.parametrize(("name", "err"), OTHER_FAILURES, ids=[c[0] for c in OTHER_FAILURES])
def test_other_failures_never_stale_and_count_against_the_cooldown(name, err):
    hn = notifs_harness()
    dest_id = add_dest(hn)
    hn.notifier.send_errs = [err]
    resp = post(hn, dest_id, "/test")
    assert (resp.status_code, error_code(resp)) == (500, "notify_unavailable")
    assert hn.db.dest(dest_id)["stale"] is False and len(hn.db.dests) == 1
    assert post(hn, dest_id, "/test").status_code == 429


def test_an_upstream_429_is_429_and_a_mid_flight_delete_is_404():
    hn = notifs_harness()
    dest_id = add_dest(hn)
    hn.notifier.send_errs = [NotifsError(429, "slow down")]
    resp = post(hn, dest_id, "/test")
    assert (resp.status_code, error_code(resp)) == (429, "rate_limited")
    assert "Retry-After" not in resp.headers
    hn.now[0] += 100
    row = hn.db.dest(dest_id)
    hn.notifier.send_errs = [REJECTED]
    hn.notifier.on_lookup = lambda: hn.db.dests.remove(row)  # deleted while the test was in flight
    gone = post(hn, dest_id, "/test")
    assert (gone.status_code, error_code(gone)) == (404, "not_found")


def test_destination_test_with_no_notifier_is_notify_unavailable_and_starts_no_cooldown():
    hn = ApiHarness(notifs=True, notifier=False, name="demo", stem="demo")
    dest_id = hn.db.add_dest(EMAIL, 5)
    assert error_code(post(hn, dest_id, "/test")) == "notify_unavailable"
    assert error_code(post(hn, dest_id, "/test")) == "notify_unavailable"  # never 429


def test_destination_routes_use_the_normalised_email():
    hn = notifs_harness()
    mine = add_dest(hn, "webhook")
    resp = post(hn, mine, "/test", as_email=f"  {EMAIL.upper()} ")
    assert resp.status_code == 200 and hn.notifier.sends[0].recipient == EMAIL
    set_up(hn)
    assert hn.do("GET", LIST, as_email=EMAIL.title()).json()["destinations"][0]["id"] == mine
