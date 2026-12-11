"""Ports go-react `notify_test.go`: /api/me with the phone object, no-store, the flag-off table, identity normalisation, the
test limiter, the store's transaction and lock contract, and the guards shared by all eight notify routes."""

import dataclasses
import json
import logging
import threading

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from psycopg_pool import PoolTimeout

from api_harness import ApiHarness, as_viewer
from appplatform.guard import BODY_CAP
from appplatform.headers import SECURITY_HEADERS_JSON_APP
from app.api import normalize_notify_email
from app.main import create_app
from app.notify import TEST_COOLDOWN_S, register_notify
from app.store import Store
from fakes import EMAIL, FakeDb, FakePool
from notify_helpers import (
    JSON_HEADERS,
    NOTIFY_ROUTES,
    NOTIFY_WRITES,
    discord_url,
    error_code,
    ntfy_post,
    notifs_harness,
    set_up,
)

OTHER = "other@example.test"


def no_effect(hn: ApiHarness) -> bool:
    n = hn.notifier
    return (
        n.provision_calls == 0 and n.reset_calls == 0 and n.sends == [] and n.create_in == [] and n.deleted == []
        and hn.db.ntfy_users == {} and hn.db.dests == []
    )


# ---- GET /api/me ------------------------------------------------------------------------------------------------------


def test_me_with_notifs_disabled_has_no_phone():
    resp = ApiHarness().do("GET", "/api/me")
    assert resp.status_code == 200
    assert resp.json() == {"email": EMAIL, "notifs": False}
    assert '"notifs":false' in resp.text and "phone" not in resp.text


def test_me_with_notifs_enabled_reports_a_fresh_person():
    # No notifs_users row: "not set up", never a 500.
    resp = notifs_harness().do("GET", "/api/me")
    assert resp.status_code == 200
    assert resp.json()["notifs"] is True
    assert '"phone":{"ntfy":false,"destinations":0,"stale_destinations":0}' in resp.text


def test_me_reads_the_phone_state_by_normalised_email():
    hn = notifs_harness()
    hn.db.ntfy_users["user@example.test"] = "u1"
    first = hn.db.add_dest("user@example.test", 1)
    hn.db.add_dest("user@example.test", 2)
    hn.db.dest(first)["stale"] = True
    hn.db.add_dest(OTHER, 9, kind="webhook", hint="xyz")
    resp = hn.do("GET", "/api/me", as_email="  User@Example.TEST")
    assert resp.status_code == 200
    assert resp.json()["phone"] == {"ntfy": True, "destinations": 2, "stale_destinations": 1}


@pytest.mark.parametrize("failure", ["fail_get_ntfy", "fail_counts", "checkout_error"])
def test_me_phone_read_failure_still_answers_200_without_phone(failure):
    hn = notifs_harness()
    setattr(hn.db, failure, PoolTimeout("couldn't get a connection after 5.00 sec") if failure == "checkout_error"
            else RuntimeError("boom"))
    resp = hn.do("GET", "/api/me")
    assert resp.status_code == 200
    assert resp.json() == {"email": EMAIL, "notifs": True}
    assert "phone" not in resp.text


def test_phone_read_failure_logs_no_email(caplog):
    hn = notifs_harness()
    hn.db.fail_get_ntfy = RuntimeError(f"raw error quoting {EMAIL}")
    with caplog.at_level(logging.INFO, logger="app"):
        hn.do("GET", "/api/me")
    assert "phone state read failed step=me class=RuntimeError" in caplog.text
    assert EMAIL not in caplog.text


# ---- no-store, the flag-off table -------------------------------------------------------------------------------------


def test_every_api_response_is_no_store():
    hn = notifs_harness()
    big = "p" * (BODY_CAP + 1000)
    cases = {
        "200": ("GET", "/api/me", {}, None),
        "201": ("POST", "/api/items", JSON_HEADERS, '{"text":"x"}'),
        "400": ("POST", "/api/items", JSON_HEADERS, "{}"),
        "401": ("GET", "/api/me", {"auth": False}, None),
        "401 unknown": ("GET", "/api/nope", {"auth": False}, None),
        "403": ("POST", "/api/items", {**JSON_HEADERS, "Origin": "https://evil.example"}, "{}"),
        "404": ("GET", "/api/nope", {}, None),
        "405": ("DELETE", "/api/items", {}, None),
        "413": ("POST", "/api/items", JSON_HEADERS, big),
        "415": ("POST", "/api/items", {}, "{}"),
        "notify 200": ("GET", "/api/notify/destinations", {}, None),
        "notify 409": ("POST", "/api/notify/ntfy/reset", JSON_HEADERS, "{}"),
    }
    for name, (method, path, extra, body) in cases.items():
        auth = extra.pop("auth", True) if "auth" in extra else True
        resp = hn.do(method, path, auth=auth, content=body, headers=extra)
        assert resp.headers["cache-control"] == "no-store", (name, resp.status_code)


def test_notify_routes_are_the_json_404_when_notifs_is_off():
    hn = ApiHarness()
    for method, path in NOTIFY_ROUTES:
        resp = hn.do(method, path, content="{}", headers=JSON_HEADERS)
        assert (resp.status_code, error_code(resp)) == (404, "not_found"), (method, path)


@pytest.mark.parametrize(("method", "path"), NOTIFY_ROUTES)
def test_flag_off_table_is_401_without_identity_and_json_404_with_it(method, path):
    hn = ApiHarness(notifs=False)
    anon = hn.do(method, path, auth=False, content="{}", headers=JSON_HEADERS)
    assert (anon.status_code, error_code(anon)) == (401, "unauthenticated")
    signed_in = hn.do(method, path, content="{}", headers=JSON_HEADERS)
    assert (signed_in.status_code, error_code(signed_in)) == (404, "not_found")
    assert signed_in.headers["cache-control"] == "no-store"


def test_a_notifs_app_without_a_client_registers_the_routes_and_answers_notify_unavailable():
    # The flag is on but the notifier is not configured: every notify call fails closed, never a 404.
    hn = ApiHarness(notifs=True, notifier=False, name="demo", stem="demo")
    hn.db.ntfy_users[EMAIL] = "u-1"
    for path in ("/api/notify/ntfy", "/api/notify/ntfy/reset", "/api/notify/ntfy/test"):
        resp = ntfy_post(hn, path)
        assert (resp.status_code, error_code(resp)) == (500, "notify_unavailable"), path


# ---- identity ---------------------------------------------------------------------------------------------------------


@pytest.mark.parametrize(("raw", "want"), [(" A@B.C ", "a@b.c"), ("x@y.z", "x@y.z"), (" Q@R.S ", "q@r.s")])
def test_notify_email_trims_and_lowercases(raw, want):
    assert normalize_notify_email(raw) == want


@pytest.mark.parametrize(("method", "path"), NOTIFY_ROUTES)
def test_every_notify_route_fails_closed_without_an_identity_in_the_request(method, path):
    # No `/api` gate here, so no identity is ever put in the request state: the handlers' own check is the only guard.
    hn = notifs_harness()
    bare = FastAPI()
    register_notify(bare, hn.app.state.deps, hn.app.state.store)
    resp = TestClient(bare, raise_server_exceptions=False).request(method, path, content="{}", headers=JSON_HEADERS)
    assert (resp.status_code, error_code(resp)) == (401, "unauthenticated")
    assert no_effect(hn)


def test_the_test_limiter_reads_the_clock_late_and_is_created_once_per_app():
    hn = notifs_harness()
    set_up(hn)
    assert TEST_COOLDOWN_S == 30.0
    assert ntfy_post(hn, "/api/notify/ntfy/test").status_code == 200
    assert ntfy_post(hn, "/api/notify/ntfy/test").status_code == 429
    hn.now[0] += TEST_COOLDOWN_S + 1  # the limiter reads deps.clock when asked, so a later clock is seen
    assert ntfy_post(hn, "/api/notify/ntfy/test").status_code == 200


# ---- the store's transaction and lock contract (the fake models the real one) ----------------------------------------


def test_store_get_ntfy_user_id_and_destination_lookups_report_a_missing_row_as_none():
    store = Store(FakePool(FakeDb()))
    assert store.get_ntfy_user_id("a@b.c") is None
    assert store.get_own_destination(1, "a@b.c") is None


def test_store_destinations_are_scoped_by_email():
    db = FakeDb()
    store = Store(FakePool(db))
    with store.transaction() as tx:
        row = tx.insert_destination("a@x.y", 5, "discord", "l", "h")
    assert store.get_own_destination(row.id, "b@x.y") is None
    assert store.set_own_destination_stale(True, row.id, "b@x.y") == 0
    assert store.delete_own_destination(row.id, "b@x.y") == 0
    with store.transaction() as tx:
        assert tx.count_destinations("a@x.y") == 1
    assert store.get_own_destination(row.id, "a@x.y") == row


def test_store_transaction_rolls_back_every_write_on_error():
    db = FakeDb()
    store = Store(FakePool(db))
    with store.transaction() as tx:
        keep = tx.insert_destination("a@x.y", 1, "discord", "keep", "h")
    with pytest.raises(RuntimeError), store.transaction() as tx:
        tx.set_ntfy_user_id("a@x.y", "u")
        tx.insert_destination("a@x.y", 2, "webhook", "new", "h")
        tx.create_item("t", "c", "task")
        tx.insert_job_run("k", "j")
        raise RuntimeError("boom")
    rows = store.list_destinations("a@x.y")
    assert [(r.id, r.stale) for r in rows] == [(keep.id, False)]
    assert store.get_ntfy_user_id("a@x.y") is None
    assert db.items == [] and db.job_runs == {}


def test_store_set_ntfy_user_id_is_idempotent_and_its_rollback_keeps_the_old_row():
    store = Store(FakePool(FakeDb()))
    with store.transaction() as tx:
        tx.set_ntfy_user_id("a@x.y", "first")
    with pytest.raises(RuntimeError), store.transaction() as tx:
        tx.set_ntfy_user_id("a@x.y", "second")
        raise RuntimeError("boom")
    assert store.get_ntfy_user_id("a@x.y") == "first"
    with store.transaction() as tx:
        tx.set_ntfy_user_id("a@x.y", "third")  # ON CONFLICT DO NOTHING
    assert store.get_ntfy_user_id("a@x.y") == "first"


def test_store_transaction_commits_on_success_and_the_lock_is_released_after_a_failure():
    store = Store(FakePool(FakeDb()))
    with store.transaction() as tx:
        tx.lock_notifs_email("a@x.y")
        tx.set_ntfy_user_id("a@x.y", "u")
    assert store.get_ntfy_user_id("a@x.y") == "u"
    with pytest.raises(RuntimeError), store.transaction() as tx:
        tx.lock_notifs_email("a@x.y")
        raise RuntimeError("boom")
    with store.transaction() as tx:
        tx.lock_notifs_email("a@x.y")  # would block for the fake's lock wait if the failure had leaked it


def test_store_lock_serialises_the_same_email_and_never_blocks_another_person():
    store = Store(FakePool(FakeDb()))
    held, release, got_it = threading.Event(), threading.Event(), threading.Event()

    def holder():
        with store.transaction() as tx:
            tx.lock_notifs_email("a@x.y")
            held.set()
            release.wait(10)

    def waiter():
        with store.transaction() as tx:
            tx.lock_notifs_email("a@x.y")
            got_it.set()

    first = threading.Thread(target=holder)
    first.start()
    assert held.wait(10)
    with store.transaction() as tx:
        tx.lock_notifs_email("b@x.y")  # a different email is not blocked
    second = threading.Thread(target=waiter)
    second.start()
    assert not got_it.wait(0.2)  # the same email waits
    assert store.destination_counts("a@x.y") == (0, 0)  # plain queries never wait on the lock
    release.set()
    first.join(10)
    second.join(10)
    assert got_it.is_set()


# ---- guards on every notify route -------------------------------------------------------------------------------------


@pytest.mark.parametrize(("method", "path"), NOTIFY_ROUTES)
def test_every_notify_route_is_401_without_identity_and_never_reaches_the_notifier(method, path):
    hn = notifs_harness()
    resp = hn.do(method, path, auth=False, content="{}", headers=JSON_HEADERS)
    assert (resp.status_code, error_code(resp)) == (401, "unauthenticated")
    assert no_effect(hn)


def test_every_notify_route_is_401_behind_the_real_access_gate_without_a_verifier():
    hn = notifs_harness()
    deps = dataclasses.replace(hn.app.state.deps, verifier=None)
    client = TestClient(create_app(deps), raise_server_exceptions=False)
    for method, path in NOTIFY_ROUTES:
        resp = client.request(method, path, content="{}", headers={**JSON_HEADERS, "Cf-Access-Jwt-Assertion": "not-a-jwt"})
        assert resp.status_code == 401, (method, path)
    assert no_effect(hn)


CROSS_SITE = {
    "cross-site": ({"Origin": "https://evil.example"}, 403, "cross_site"),
    "fetch metadata": ({"Sec-Fetch-Site": "cross-site"}, 403, "cross_site"),
    "not json": ({"Content-Type": "text/plain"}, 415, "unsupported_media_type"),
    "no content type": ({"Content-Type": ""}, 415, "unsupported_media_type"),
}


@pytest.mark.parametrize(("method", "path"), NOTIFY_WRITES)
@pytest.mark.parametrize("name", list(CROSS_SITE))
def test_notify_writes_refuse_cross_site_and_415_without_effect(method, path, name):
    hn = notifs_harness()
    extra, status, code = CROSS_SITE[name]
    resp = hn.do(method, path, content="{}", headers={**JSON_HEADERS, **extra})
    assert (resp.status_code, error_code(resp)) == (status, code)
    assert no_effect(hn)


@pytest.mark.parametrize(("method", "path"), NOTIFY_WRITES)
def test_notify_writes_are_413_by_known_length_and_when_chunked_without_effect(method, path):
    hn = notifs_harness()
    big = "p" * (BODY_CAP + 1000)
    known = hn.do(method, path, content=big, headers=JSON_HEADERS)
    assert (known.status_code, error_code(known)) == (413, "too_large")
    raw = big.encode()
    headers = {**as_viewer(), **JSON_HEADERS, "transfer-encoding": "chunked"}
    status, text = hn.drive(method, path, headers, [raw[i : i + 1000] for i in range(0, len(raw), 1000)])
    assert (status, json.loads(text)) == (413, {"error": "too_large"})
    assert no_effect(hn)


@pytest.mark.parametrize(("method", "path"), NOTIFY_WRITES)
@pytest.mark.parametrize("length", ["abc", "-1", "1e3", "", "+5", "1 2"])
def test_a_garbled_content_length_on_a_notify_write_is_400_bad_request(method, path, length):
    # Go's net/http answered 400 before the handler ran; the guard maps it for POST and DELETE alike.
    hn = notifs_harness()
    headers = {**as_viewer(), **JSON_HEADERS, "content-length": length}
    status, text = hn.drive(method, path, headers, [b"{}"])
    assert (status, json.loads(text)) == (400, {"error": "bad_request"}), length
    assert no_effect(hn)


@pytest.mark.parametrize(("method", "path"), NOTIFY_ROUTES)
def test_notify_routes_answer_405_for_another_method(method, path):
    hn = notifs_harness()
    resp = hn.do("PUT", path, content="{}", headers=JSON_HEADERS)
    assert (resp.status_code, error_code(resp)) == (405, "method_not_allowed")


def test_notify_routes_never_answer_502_503_504_and_carry_the_headers():
    hn = notifs_harness()
    set_up(hn)
    hn.db.fail_get_ntfy = hn.db.fail_counts = RuntimeError("boom")
    n = hn.notifier
    n.provision_err = n.reset_err = EOFError("eof")
    n.send_errs = [EOFError("eof")]
    for method, path in NOTIFY_ROUTES:
        resp = hn.do(method, path, content="{}", headers=JSON_HEADERS)
        assert not 502 <= resp.status_code <= 504, (method, path)
        assert resp.headers["cache-control"] == "no-store"
        for name, value in SECURITY_HEADERS_JSON_APP:
            assert resp.headers[name] == value, (method, path, name)


def test_the_notify_body_cap_stops_pulling_at_the_cap():
    hn = notifs_harness()
    headers = {**as_viewer(), **JSON_HEADERS, "transfer-encoding": "chunked"}
    status, _ = hn.drive("POST", "/api/notify/ntfy", headers, [b"p" * (BODY_CAP // 2 + 400)] * 6)
    assert status == 413
    assert hn.received < 6


def test_the_route_table_is_exactly_what_the_app_registers():
    hn = notifs_harness()
    registered = {
        (m, r.path.replace("{id}", "1")) for r in hn.app.routes if r.path.startswith("/api/notify/")
        for m in getattr(r, "methods", ()) or ()
    }
    assert registered == set(NOTIFY_ROUTES)
    off = ApiHarness()
    assert [r for r in off.app.routes if r.path.startswith("/api/notify/")] == []


def test_discord_fixture_is_a_public_discord_webhook():
    assert discord_url().startswith("https://discord.com/api/webhooks/")
