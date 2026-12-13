"""Ports the go-react members_test.go names: the prefix search and record-member (which lives in the /api middleware)."""

import logging

import pytest

from api_harness import ApiHarness
from app.api import (
    MAX_MEMBER_SUGGESTIONS,
    MEMBER_SEARCH_LIMIT,
    MEMBER_SEARCH_WINDOW_S,
    normalize_member_prefix,
    prefix_upper,
)
from fakes import EMAIL

DISTINCT_Q = "zqxdistinct"


@pytest.fixture
def hn():
    return ApiHarness()


def search(hn: ApiHarness, q: str, as_email: str = EMAIL):
    return hn.do("GET", "/api/members?q=" + q, as_email=as_email)


def members_of(resp) -> list[str]:
    assert resp.status_code == 200, resp.text
    return resp.json()["members"]


def test_prefix_upper_edges():
    for given, want in {"ab": "ac", "a~": "a\x7f", "zz": "z{", "a_": "a`", "a%": "a&", "a\\": "a]"}.items():
        assert prefix_upper(given) == want, given


@pytest.mark.parametrize(
    ("given", "want"),
    [
        ("AB", "ab"), ("  Ab ", "ab"), ("a", None), ("", None), ("a" * 64, "a" * 64), ("a" * 65, None),
        ("a b", None), ("aé", None), ("a\x7f", None), ("a~", "a~"),
        ("Kb", None),  # the Kelvin sign lower-cases to ASCII k but is rejected
        ("　ab　", "ab"), ("\x1cab", None),  # Go's TrimSpace set, not Python's
    ],
)
def test_normalize_member_prefix(given, want):
    assert normalize_member_prefix(given) == want


def test_search_members_basics(hn):
    hn.db.members.update({"ab@x.test", "abc@x.test", "a_b@x.test", "a%b@x.test", "a\\b@x.test", EMAIL, "zz@x.test"})
    resp = search(hn, "ab")
    assert members_of(resp) == ["ab@x.test", "abc@x.test"]
    assert resp.headers["cache-control"] == "no-store"
    # %, _ and \ are literal: the search is a byte range, never a LIKE pattern
    for q, want in {"a_": "a_b@x.test", "a%25": "a%b@x.test", "a%5C": "a\\b@x.test"}.items():
        assert members_of(search(hn, q)) == [want], q


def test_search_members_empty_is_array_not_null(hn):
    assert search(hn, "nomatch").text.strip() == '{"members":[]}'


def test_search_members_excludes_viewer_case_insensitively(hn):
    hn.db.members.update({"user@example.test", "usera@example.test"})
    assert members_of(search(hn, "user", as_email="User@Example.TEST")) == ["usera@example.test"]


def test_search_members_byte_order_and_cap(hn):
    hn.db.members.update(
        {"mma@x.test", "mm_@x.test", "mm\\@x.test", "mm%@x.test", "mm1@x.test", "mm2@x.test", "mm3@x.test", "mm4@x.test",
         "mm5@x.test", "mm6@x.test", "mm7@x.test", "mm8@x.test", "mm9@x.test", "mm0@x.test"}
    )
    got = members_of(search(hn, "mm"))
    # byte order: % 0x25, digits 0x30-0x39; the cap of 8 cuts the rest
    assert got == ["mm%@x.test"] + [f"mm{d}@x.test" for d in range(7)]
    assert len(got) == MAX_MEMBER_SUGGESTIONS


@pytest.mark.parametrize("q", ["", "a", "a%20b", "%C3%A9%C3%A9", "a" * 65, "%20%20a"])
def test_search_members_invalid_q_issues_no_query(hn, q):
    hn.db.members.add("ab@x.test")
    resp = search(hn, q)
    assert (resp.status_code, resp.text.strip()) == (200, '{"members":[]}'), q
    assert hn.db.searches == 0


def test_search_members_uses_the_first_q(hn):
    hn.db.members.update({"ab@x.test", "cd@x.test"})
    assert members_of(hn.do("GET", "/api/members?q=ab&q=cd")) == ["ab@x.test"]


def test_search_members_rate_limit(hn):
    for i in range(MEMBER_SEARCH_LIMIT):
        assert search(hn, "x" if i % 2 else "ab").status_code == 200  # an invalid q still consumes budget
    limited = search(hn, "ab", as_email=EMAIL.upper())  # a case variant shares the budget
    assert limited.status_code == 429 and limited.json() == {"error": "rate_limited"}
    assert int(limited.headers["retry-after"]) >= 1
    assert search(hn, "ab", as_email="other@example.test").status_code == 200
    hn.now[0] += MEMBER_SEARCH_WINDOW_S + 1
    assert search(hn, "ab").status_code == 200


@pytest.mark.parametrize("identity", ["", "   "])
def test_search_members_blank_identity_is_401_and_records_nothing(hn, identity):
    assert search(hn, "ab", as_email=identity).status_code == 401
    assert hn.db.members == set()


def test_record_member_on_every_authenticated_request(hn):
    for _ in range(5):
        assert hn.do("GET", "/api/me", as_email="  Mixed@Case.Test ").status_code == 200
    assert hn.db.members == {"mixed@case.test"}


def test_record_member_on_404_and_405_and_not_unauthenticated(hn):
    assert hn.do("GET", "/api/nope").status_code == 404
    assert hn.db.members == {EMAIL}
    other = ApiHarness()
    assert other.do("DELETE", "/api/items").status_code == 405
    assert other.db.members == {EMAIL}
    anon = ApiHarness()
    assert anon.do("GET", "/api/nope", auth=False).status_code == 401
    assert anon.do("DELETE", "/api/items", auth=False).status_code == 401
    assert anon.do("GET", "/api/members?q=ab", auth=False).status_code == 401
    assert anon.db.members == set()


def test_record_member_on_a_rate_limited_request(hn):
    for _ in range(MEMBER_SEARCH_LIMIT):
        search(hn, "ab")
    hn.db.members.clear()
    assert search(hn, "ab").status_code == 429
    assert hn.db.members == {EMAIL}


def test_record_member_failure_does_not_fail_the_request_and_logs_no_email(hn, caplog):
    hn.db.fail_members = RuntimeError("raw-record-error")
    with caplog.at_level(logging.INFO, logger="app"):
        assert hn.do("GET", "/api/me").status_code == 200
    errors = [r for r in caplog.records if r.levelno >= logging.ERROR]
    assert len(errors) == 1 and "record member failed class=RuntimeError" in errors[0].getMessage()
    assert EMAIL not in caplog.text and "raw-record-error" not in caplog.text


def test_search_members_store_failure(hn, caplog):
    hn.db.fail_search = RuntimeError("raw-search-error")
    with caplog.at_level(logging.INFO, logger="app"):
        resp = search(hn, DISTINCT_Q)
    assert (resp.status_code, resp.json()) == (500, {"error": "internal"})
    assert "search members failed class=RuntimeError" in caplog.text
    for bad in (DISTINCT_Q, EMAIL, "raw-search-error"):
        assert bad not in caplog.text


def test_search_members_request_log_omits_query(hn, caplog):
    hn.db.members.add(DISTINCT_Q + "@x.test")
    with caplog.at_level(logging.INFO, logger="app"):
        assert len(members_of(search(hn, DISTINCT_Q))) == 1
    assert "request method=GET path='/api/members'" in caplog.text
    assert DISTINCT_Q not in caplog.text
