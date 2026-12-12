"""Ports the go-react server_test.go names for /api/me, /api/items and the state-change guard (items and tasks)."""

import json
import logging

import pytest
from psycopg_pool import PoolTimeout

from api_harness import HOST, ApiHarness, as_viewer
from appplatform.guard import BODY_CAP
from fakes import EMAIL

STATE_CHANGING = ["/api/items", "/api/tasks"]
JSON_HEADERS = {"Content-Type": "application/json"}


@pytest.fixture
def hn():
    return ApiHarness()


def error_code(resp) -> str:
    assert resp.headers["content-type"] == "application/json"
    return resp.json()["error"]


def no_effect(hn: ApiHarness) -> bool:
    return hn.db.items == [] and hn.db.job_runs == {} and hn.enqueuer.calls == []


def test_me(hn):
    resp = hn.do("GET", "/api/me")
    assert resp.status_code == 200
    assert resp.json() == {"email": EMAIL, "notifs": False}


def test_list_items_newest_first_and_empty_is_an_array(hn):
    empty = hn.do("GET", "/api/items")
    assert (empty.status_code, empty.text.strip()) == (200, '{"items":[]}')
    for text in ("first", "second"):
        assert hn.post_json("/api/items", json.dumps({"text": text})).status_code == 201
    got = hn.do("GET", "/api/items").json()["items"]
    assert [i["text"] for i in got] == ["second", "first"]
    top = got[0]
    assert (top["created_at"], top["source"], top["created_by"]) == ("2026-01-02T03:04:05Z", "user", EMAIL)
    assert set(top) == {"id", "text", "created_by", "source", "created_at"}


def test_list_items_store_failure_is_500(hn, caplog):
    hn.db.fail_list = RuntimeError("raw-list-error")
    with caplog.at_level(logging.INFO, logger="app.api"):
        resp = hn.do("GET", "/api/items")
    assert (resp.status_code, error_code(resp)) == (500, "internal")
    assert "list items failed class=RuntimeError" in caplog.text
    assert "raw-list-error" not in caplog.text


def test_create_item(hn):
    resp = hn.post_json("/api/items", '{"text":"  hello  "}')
    assert resp.status_code == 201
    got = resp.json()
    assert (got["text"], got["created_by"], got["source"]) == ("hello", EMAIL, "user")
    assert got["id"] != 0
    assert len(hn.db.items) == 1


@pytest.mark.parametrize("text", ["a" * 200, "é" * 200, " x ", "\U0001f600" * 200, "　x　"])
def test_create_item_text_limits_accepted(hn, text):
    resp = hn.post_json("/api/items", json.dumps({"text": text}))
    assert resp.status_code == 201, len(text)
    assert resp.json()["text"] == text.strip("　 ")


BAD_BODIES = {
    "malformed JSON": '{"text":',
    "empty body": "",
    "missing text": "{}",
    "null text": '{"text":null}',
    "number text": '{"text":5}',
    "object text": '{"text":{"a":1}}',
    "array body": '["x"]',
    "empty text": '{"text":""}',
    "blank text": '{"text":"   \\n\\t "}',
    "201 characters": '{"text":"' + "a" * 201 + '"}',
    "201 multibyte": '{"text":"' + "é" * 201 + '"}',
    "201 astral": '{"text":"' + "\U0001f600" * 201 + '"}',
    "NUL character": '{"text":"a\\u0000b"}',
    "deeply nested array": "[" * 3000,
    "deeply nested object": '{"text":' * 500,
}


@pytest.mark.parametrize("name", list(BAD_BODIES))
def test_create_item_text_limits_rejected(hn, name):
    resp = hn.post_json("/api/items", BAD_BODIES[name])
    assert resp.status_code == 400, name
    assert error_code(resp) == "invalid_text"
    assert hn.db.items == []


def test_invalid_utf8_and_a_lone_surrogate_become_the_replacement_character_as_in_go(hn):
    assert hn.post_json("/api/items", b'{"text":"\xff\xfe"}').json()["text"] == "��"
    assert hn.post_json("/api/items", '{"text":"a\\ud800b"}').json()["text"] == "a�b"
    assert len(hn.db.items) == 2


def test_the_trim_set_is_gos_not_pythons(hn):
    # U+0085 and U+00A0 are trimmed (Go's unicode.IsSpace); U+001C is not (Python's str.strip would trim it).
    assert hn.post_json("/api/items", '{"text":"\\u0085\\u00a0x\\u00a0\\u0085"}').json()["text"] == "x"
    assert hn.post_json("/api/items", '{"text":"\\u001cx\\u001c"}').json()["text"] == "\x1cx\x1c"
    assert hn.post_json("/api/items", '{"text":"\\u001c"}').status_code == 201


def test_create_item_store_failure_is_500(hn, caplog):
    hn.db.fail_items = RuntimeError("raw-insert-error")
    with caplog.at_level(logging.INFO, logger="app.api"):
        resp = hn.post_json("/api/items", '{"text":"x"}')
    assert (resp.status_code, error_code(resp)) == (500, "internal")
    assert "create item failed class=RuntimeError" in caplog.text
    assert "raw-insert-error" not in caplog.text


def test_handlers_fail_closed_without_an_identity(hn):
    # Behind the gate this cannot happen; with the gate removed every handler must still refuse (Go `s.email`).
    bare = hn.bare_client()
    assert bare.get("/api/me").status_code == 401
    assert bare.get("/api/members?q=ab").status_code == 401
    for path in STATE_CHANGING:
        assert bare.post(path, content="{}", headers=JSON_HEADERS).status_code == 401
    assert no_effect(hn)


@pytest.mark.parametrize(
    ("method", "path"),
    [("POST", "/api/me"), ("PUT", "/api/items"), ("DELETE", "/api/items"), ("GET", "/api/tasks"), ("PATCH", "/api/tasks")],
)
def test_wrong_methods_on_the_real_routes_are_json_405(hn, method, path):
    resp = hn.do(method, path, content="{}", headers=JSON_HEADERS)
    assert (resp.status_code, error_code(resp)) == (405, "method_not_allowed")
    assert no_effect(hn)


def test_never_answers_502_503_504_when_every_dependency_fails(hn):
    hn.db.checkout_error = RuntimeError("database down")
    hn.enqueuer.error = RuntimeError("redis down")
    calls = [("GET", "/api/items"), ("POST", "/api/items"), ("POST", "/api/tasks"), ("GET", "/api/members?q=ab")]
    for method, path in calls:
        resp = hn.do(method, path, content='{"text":"x"}', headers=JSON_HEADERS)
        assert resp.status_code == 500, (method, path)


def test_a_pool_timeout_in_a_handler_is_500_internal_and_record_member_swallows_it(hn, caplog):
    hn.db.checkout_error = PoolTimeout("couldn't get a connection after 5.00 sec")
    with caplog.at_level(logging.INFO, logger="app"):
        listed = hn.do("GET", "/api/items")
        created = hn.post_json("/api/items", '{"text":"x"}')
        searched = hn.do("GET", "/api/members?q=ab")
    for resp in (listed, created, searched):
        assert (resp.status_code, error_code(resp)) == (500, "internal")
    assert "record member failed class=PoolTimeout" in caplog.text  # swallowed, the request still reached its handler
    assert "list items failed class=PoolTimeout" in caplog.text
    assert EMAIL not in caplog.text


CROSS_SITE = {
    "foreign origin": {"Origin": "https://evil.example"},
    "null origin": {"Origin": "null"},
    "origin other port": {"Origin": f"https://{HOST}:8443"},
    "fetch cross-site": {"Sec-Fetch-Site": "cross-site"},
    "origin and fetch": {"Origin": f"https://{HOST}", "Sec-Fetch-Site": "cross-site"},
    "origin as subdomain": {"Origin": f"https://x.{HOST}"},
}


@pytest.mark.parametrize("path", STATE_CHANGING)
@pytest.mark.parametrize("name", list(CROSS_SITE))
def test_cross_site_state_changes_are_refused(hn, name, path):
    resp = hn.post_json(path, '{"text":"x"}', headers=CROSS_SITE[name])
    assert resp.status_code == 403, name
    assert error_code(resp) == "cross_site"
    assert no_effect(hn)  # the member row may exist: record-member runs before the guard, as in go-react


SAME_ORIGIN = {
    "origin matches host": {"Origin": f"https://{HOST}"},
    "same-origin fetch": {"Origin": f"https://{HOST}", "Sec-Fetch-Site": "same-origin"},
    "no origin": {},
}


@pytest.mark.parametrize("name", list(SAME_ORIGIN))
def test_same_origin_state_changes_pass(hn, name):
    assert hn.post_json("/api/items", '{"text":"x"}', headers=SAME_ORIGIN[name]).status_code == 201


@pytest.mark.parametrize("path", STATE_CHANGING)
@pytest.mark.parametrize(
    "content_type", ["", "text/plain", "application/x-www-form-urlencoded", "application/jsonx", "multipart/form-data; boundary=x"]
)
def test_state_changes_need_json_content_type(hn, path, content_type):
    headers = {"Content-Type": content_type} if content_type else {}
    resp = hn.do("POST", path, content='{"text":"x"}', headers=headers)
    assert resp.status_code == 415, content_type
    assert error_code(resp) == "unsupported_media_type"
    assert no_effect(hn)


def test_json_with_a_charset_is_accepted(hn):
    resp = hn.do("POST", "/api/items", content='{"text":"x"}', headers={"Content-Type": "application/json; charset=utf-8"})
    assert resp.status_code == 201


def big_body() -> bytes:
    return ('{"text":"x","pad":"' + "p" * BODY_CAP + '"}').encode()


@pytest.mark.parametrize("path", STATE_CHANGING)
def test_bodies_over_4_kib_are_413_by_known_length(hn, path):
    resp = hn.post_json(path, big_body())
    assert (resp.status_code, error_code(resp)) == (413, "too_large")
    assert no_effect(hn)


@pytest.mark.parametrize("path", STATE_CHANGING)
def test_bodies_over_4_kib_are_413_when_chunked(hn, path):
    # No Content-Length: only the counting read in the async adapter can refuse it, and it stops pulling at the cap.
    body = big_body()
    parts = [body[i : i + 1000] for i in range(0, len(body), 1000)]
    headers = {**as_viewer(), **JSON_HEADERS, "transfer-encoding": "chunked"}
    status, text = hn.drive("POST", path, headers, parts)
    assert (status, json.loads(text)) == (413, {"error": "too_large"})
    assert no_effect(hn)


def test_the_counting_read_stops_pulling_at_the_cap(hn):
    headers = {**as_viewer(), **JSON_HEADERS, "transfer-encoding": "chunked"}
    parts = [b"p" * (BODY_CAP // 2 + 400)] * 6  # the second part passes the cap; four more are never requested
    status, _ = hn.drive("POST", "/api/items", headers, parts)
    assert status == 413
    assert hn.received < len(parts)


def test_a_body_of_exactly_the_cap_still_passes_known_and_chunked(hn):
    exact = '{"text":"x","pad":"' + "p" * (BODY_CAP - len('{"text":"x","pad":""}')) + '"}'
    assert len(exact) == BODY_CAP
    assert hn.post_json("/api/items", exact).status_code == 201
    headers = {**as_viewer(), **JSON_HEADERS, "transfer-encoding": "chunked"}
    raw = exact.encode()
    status, _ = hn.drive("POST", "/api/items", headers, [raw[:2000], raw[2000:]])
    assert status == 201
    assert len(hn.db.items) == 2


def test_unsupported_media_type_wins_over_too_large(hn):
    resp = hn.do("POST", "/api/items", content="p" * (BODY_CAP + 1000))
    assert resp.status_code == 415  # the content-type gate runs before the body cap


def test_an_oversized_json_body_is_413(hn):
    resp = hn.do("POST", "/api/items", content="p" * (BODY_CAP + 1000), headers=JSON_HEADERS)
    assert resp.status_code == 413


@pytest.mark.parametrize("path", STATE_CHANGING)
@pytest.mark.parametrize("length", ["abc", "-1", "1e3", "", "+5", "1 2"])
def test_a_garbled_content_length_is_400_bad_request(hn, path, length):
    # Go's net/http answered 400 before the handler ran; the guard maps it and the app never reads the body.
    headers = {**as_viewer(), **JSON_HEADERS, "content-length": length}
    status, text = hn.drive("POST", path, headers, [b'{"text":"x"}'])
    assert (status, json.loads(text)) == (400, {"error": "bad_request"}), length
    assert no_effect(hn)


def test_unauthenticated_state_changes_have_no_effect(hn):
    for path in STATE_CHANGING:
        assert hn.do("POST", path, auth=False, content='{"text":"x"}', headers=JSON_HEADERS).status_code == 401
    assert no_effect(hn) and hn.db.members == set()
