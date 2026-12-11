"""Ports go-htmx guard_test.go. The basename differs from appplatform/tests/test_guard.py on purpose: one pytest run
collects both directories. The guard runs in the before-request chain and parses the form itself."""

import pytest

from fakes import EMAIL
from harness import FORM, HOST, Harness, body_of, form_headers

CAP = 4096
JSON = {"Content-Type": "application/json"}


def assert_refused(hn: Harness, rec, want: int) -> None:
    assert rec.status_code == want
    assert rec.headers["Content-Type"].startswith("text/plain")
    assert "X-App-Fragment" not in rec.headers
    assert not [h for h in rec.headers.keys() if h.upper().startswith("HX-")]
    assert not hn.touched_database()  # no pool checkout at all: no item, no member row


CASES = {
    "foreign origin": (form_headers(Origin="https://evil.example"), b"text=hi", 403, False),
    "null origin": (form_headers(Origin="null"), b"text=hi", 403, False),
    "other port": (form_headers(Origin=f"https://{HOST}:8443"), b"text=hi", 403, False),
    "subdomain": (form_headers(Origin=f"https://evil.{HOST}"), b"text=hi", 403, False),
    "cross-site fetch": (form_headers(**{"Sec-Fetch-Site": "cross-site"}), b"text=hi", 403, False),
    "same-site fetch": (form_headers(**{"Sec-Fetch-Site": "same-site"}), b"text=hi", 403, False),
    "foreign origin with same-origin fetch": (form_headers(Origin="https://evil.example"), b"text=hi", 403, False),
    "two origins, one foreign": (form_headers(Origin=f"https://{HOST}, https://evil.example"), b"text=hi", 403, False),
    "both headers missing": ({"Content-Type": FORM}, b"text=hi", 403, False),
    "json content type": (form_headers(**JSON), b'{"text":"hi"}', 415, False),
    "no content type": (form_headers(**{"Content-Type": ""}), b"text=hi", 415, False),
    "oversized json is 415 not 413": (form_headers(**JSON), body_of(CAP + 1), 415, False),
    "foreign origin with json body": (form_headers(Origin="https://evil.example", **JSON), b'{"text":"hi"}', 403, False),
    "over the cap": (form_headers(), body_of(CAP + 1), 413, False),
    "over the cap, chunked": (form_headers(), body_of(CAP + 1), 413, True),
    "far over the cap, chunked": (form_headers(), body_of(CAP * 40), 413, True),
    "malformed percent escape": (form_headers(), b"text=%zz", 400, False),
    "semicolon separator": (form_headers(), b"text=a;b=c", 400, False),
    "garbled content length": (form_headers(**{"Content-Length": "abc"}), b"text=hi", 400, False),
}


@pytest.mark.parametrize("name", sorted(CASES))
def test_form_guard_refusals(name):
    headers, body, want, chunked = CASES[name]
    hn = Harness()
    assert_refused(hn, hn.post_form(body, headers, chunked=chunked), want)


def test_a_413_is_plain_text_too_large_for_htmx_and_plain_posts_alike():
    for extra in ({}, {"HX-Request": "true", "HX-Target": "add-form"}):
        hn = Harness()
        rec = hn.post_form(body_of(CAP * 3), form_headers(**extra), chunked=True)
        assert_refused(hn, rec, 413)
        assert rec.get_data(as_text=True) == "too large\n"


@pytest.mark.parametrize("drop", ["same-origin", "origin only, no fetch site"])
def test_form_guard_passes_same_origin_and_matching_origin_without_fetch_metadata(drop):
    hn = Harness()
    headers = form_headers() if drop == "same-origin" else form_headers(**{"Sec-Fetch-Site": ""})
    rec = hn.post_form(b"text=hi", headers)
    assert rec.status_code == 303 and rec.headers["Location"] == "/"
    assert [row[1] for row in hn.db.items] == ["hi"]
    assert hn.db.members == {EMAIL}  # a passing request records the viewer, after the guard


def test_the_handler_sees_the_parsed_form():
    hn = Harness()
    hn.post_form(b"text=hello+world%21")
    assert [row[1] for row in hn.db.items] == ["hello world!"]


@pytest.mark.parametrize("chunked", [False, True])
def test_the_body_cap_boundary(chunked):
    hn = Harness()
    exact = b"text=hi&pad=" + b"a" * (CAP - len(b"text=hi&pad="))  # a valid note, padded to exactly the cap
    assert len(exact) == CAP
    assert hn.post_form(exact, chunked=chunked).status_code == 303
    assert len(hn.db.items) == 1
    assert hn.post_form(exact + b"a", chunked=chunked).status_code == 413
    assert len(hn.db.items) == 1
    assert body_of(CAP).startswith(b"text=")  # the unpadded body is a 200+ character note: a 422, not a guard refusal
    assert hn.post_form(body_of(CAP), chunked=chunked).status_code == 422


@pytest.mark.parametrize(
    ("path", "body", "status", "want"),
    [
        ("/notes?text=query", b"text=body", 303, ["body"]),
        ("/notes?text=query", b"other=1", 422, []),
        ("/notes?%zz", b"text=body", 303, ["body"]),
        ("/notes", b"text=first&text=second", 303, ["first"]),
    ],
    ids=["query text ignored", "query only is empty", "malformed query is fine", "duplicate text first wins"],
)
def test_the_guard_reads_the_body_not_the_query(path, body, status, want):
    hn = Harness()
    assert hn.post_form(body, path=path).status_code == status
    assert [row[1] for row in hn.db.items] == want


@pytest.mark.parametrize("value", ["Same-Origin", "SAME-ORIGIN", "same-origin "])
def test_sec_fetch_site_is_an_exact_match(value):
    hn = Harness()
    assert_refused(hn, hn.post_form(b"text=hi", form_headers(**{"Sec-Fetch-Site": value})), 403)


def test_a_host_with_upper_case_letters_never_equals_the_browsers_origin():
    hn = Harness()
    rec = hn.open("POST", "/notes", headers={**form_headers(), "Host": HOST.upper()}, body=b"text=hi")
    assert_refused(hn, rec, 403)


def test_a_malformed_query_never_makes_a_valid_body_a_400_and_nothing_parses_it():
    hn = Harness()
    assert hn.post_form(b"text=ok", path="/notes?%zz&=").status_code == 303


def test_a_chunked_oversize_body_writes_no_row_and_no_member():
    hn = Harness()
    assert_refused(hn, hn.post_form(body_of(CAP + 1), chunked=True), 413)
    assert hn.db.items == [] and hn.db.members == set()


def test_the_guard_wins_before_the_database_even_when_the_store_would_fail():
    hn = Harness()
    hn.db.fail_members = RuntimeError("boom")
    hn.db.fail_items = RuntimeError("boom")
    assert_refused(hn, hn.post_form(b"text=hi", form_headers(Origin="https://evil.example")), 403)
    assert hn.db.checkouts == 0


def test_get_requests_skip_the_guard_but_record_the_viewer():
    hn = Harness()
    assert hn.get("/notes", headers={"Origin": "https://evil.example"}).status_code == 200
    assert hn.db.members == {EMAIL}


def test_the_jobs_bearer_post_is_not_refused_by_the_guard():
    hn = Harness()
    rec = hn.jobs_post("/_jobs/add-note", b'{"v":1}', headers={"Content-Type": "application/json", "Origin": "https://evil.example"})
    assert rec.status_code == 400 and rec.get_data(as_text=True) == "bad request body\n"  # the handler's reply, not the guard's
