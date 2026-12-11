"""Ports go-htmx members_extra_test.go: GET /members?q= prefix search, its limiter and its store-failure replies."""

import pytest
from psycopg_pool import PoolTimeout

from app.members import MAX_SUGGESTIONS, normalize_member_prefix, prefix_upper
from fakes import EMAIL
from harness import Harness


def seeded(*emails: str) -> Harness:
    hn = Harness()
    hn.db.members.update(emails)
    return hn


def options(rec) -> list[str]:
    body = rec.get_data(as_text=True)
    return [part.split('"')[1] for part in body.split("<option value=")[1:]]


@pytest.mark.parametrize(
    ("raw", "want"),
    [("al", "al"), ("  Al  ", "al"), ("ALICE@EXAMPLE.TEST", "alice@example.test"), ("a" * 64, "a" * 64), ("~~", "~~"), ("!!", "!!")],
)
def test_normalize_accepts(raw, want):
    assert normalize_member_prefix(raw) == (want, True)


@pytest.mark.parametrize(
    "raw", ["", "a", " a ", "a" * 65, "a b", "a\tb", chr(0xE9) * 2, "a" + chr(0xE9), chr(0x212A) * 2, "a\x7f", "a\x00", "a" + chr(0xA0) + "b"],
)
def test_normalize_refuses(raw):
    assert normalize_member_prefix(raw) == ("", False)


def test_prefix_upper_increments_the_last_byte():
    assert prefix_upper("al") == "am" and prefix_upper("a~") == "a\x7f" and prefix_upper("ab1") == "ab2"


def test_search_returns_options_without_the_viewer_in_byte_order():
    hn = seeded(EMAIL, "viewer2@example.com", "view@example.com", "other@example.com", "VIEWER3@example.com")
    rec = hn.get("/members?q=view")
    assert rec.status_code == 200 and rec.headers["X-App-Fragment"] == "1" and "HX-Retarget" not in rec.headers
    assert options(rec) == ["view@example.com", "viewer2@example.com"]  # no viewer, no other prefix, no upper-case row


def test_search_is_case_insensitive_on_the_query():
    hn = seeded("alice@example.com")
    assert options(hn.get("/members?q=ALI")) == ["alice@example.com"]


def test_search_caps_at_eight_and_orders_by_bytes():
    hn = seeded(*[f"user{i}@example.com" for i in range(12)])
    got = options(hn.get("/members?q=user"))
    assert len(got) == MAX_SUGGESTIONS == 8 and got == sorted(got)


@pytest.mark.parametrize("query", ["", "?q=", "?q=a", "?q=%20a%20", "?q=a%20b", "?q=" + "a" * 65, "?q=%C3%A9%C3%A9", "?other=x"])
def test_an_invalid_query_is_an_empty_list_and_never_touches_the_search(query):
    hn = seeded("aa@example.com")
    rec = hn.get("/members" + query)
    assert rec.status_code == 200 and rec.get_data(as_text=True) == "" and hn.db.searches == 0


def test_the_first_q_value_is_used():
    hn = seeded("alice@example.com", "bob@example.com")
    assert options(hn.get("/members?q=al&q=bo")) == ["alice@example.com"]


def test_html_special_characters_in_an_email_are_escaped():
    hn = seeded('a"b&c@example.com')
    body = hn.get("/members?q=a%22").get_data(as_text=True)
    assert body == '<option value="a&#34;b&amp;c@example.com"></option>'


def test_a_wildcard_in_the_query_is_a_literal_prefix():
    hn = seeded("a%x@example.com", "abx@example.com")
    assert options(hn.get("/members?q=a%25")) == ["a%x@example.com"]


def test_a_store_failure_is_an_empty_500_without_a_retarget(caplog):
    hn = seeded("aa@example.com")
    hn.db.fail_search = RuntimeError("secret-detail")
    rec = hn.get("/members?q=aa", headers={"HX-Request": "true"})
    assert rec.status_code == 500 and rec.get_data() == b"" and rec.headers["X-App-Fragment"] == "1"
    assert not [name for name in rec.headers.keys() if name.upper() in ("HX-RETARGET", "HX-RESWAP")]
    assert "search members failed class=RuntimeError" in caplog.text and "secret-detail" not in caplog.text


def test_a_pool_timeout_is_the_same_empty_500_not_the_bare_fixed_500(caplog):
    hn = seeded("aa@example.com")
    hn.db.checkout_error = PoolTimeout("no connection")
    rec = hn.get("/members?q=aa")
    assert rec.status_code == 500 and rec.get_data() == b"" and rec.headers["X-App-Fragment"] == "1"
    assert "search members failed class=PoolTimeout" in caplog.text
    assert rec.get_data(as_text=True) != "internal error\n"


def test_a_failing_record_member_does_not_stop_the_search():
    hn = seeded("aa@example.com")
    hn.db.fail_members = RuntimeError("boom")
    assert options(hn.get("/members?q=aa")) == ["aa@example.com"]


class Clock:
    def __init__(self):
        self.now = 1000.0

    def __call__(self) -> float:
        return self.now


def test_the_limiter_allows_sixty_a_minute_per_viewer_then_429_with_retry_after():
    clock = Clock()
    hn = Harness(clock=clock)
    for _ in range(60):
        assert hn.get("/members?q=aa").status_code == 200
    rec = hn.get("/members?q=aa")
    assert rec.status_code == 429 and rec.get_data() == b"" and rec.headers["X-App-Fragment"] == "1"
    assert int(rec.headers["Retry-After"]) >= 1 and "HX-Retarget" not in rec.headers
    clock.now += 61
    assert hn.get("/members?q=aa").status_code == 200


def test_a_limited_call_never_reaches_the_store_and_the_limiter_is_per_app_instance():
    class Other:
        def verify(self, token: str) -> str:
            return "other@example.com"

    clock = Clock()
    hn = Harness(clock=clock)
    for _ in range(60):
        hn.get("/members?q=aa")
    searches = hn.db.searches
    assert hn.get("/members?q=aa").status_code == 429 and hn.db.searches == searches
    other = Harness(clock=clock, verifier=Other())
    assert other.get("/members?q=aa").status_code == 200  # a different app instance, a different limiter


def test_every_call_counts_even_with_an_invalid_query():
    hn = Harness(clock=Clock())
    for _ in range(60):
        hn.get("/members?q=a")
    assert hn.get("/members?q=aa").status_code == 429


def test_members_is_get_only():
    hn = Harness()
    rec = hn.open("POST", "/members", body=b"q=aa")
    assert rec.status_code == 405 and rec.headers["Allow"] == "GET"
