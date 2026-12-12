"""Ports of go-htmx guard_test.go (form mode) and go-react stateChanging (json mode) refusal tables."""

import pytest

from appplatform.guard import BODY_CAP, Refusal, state_change_refusal

HOST = "app.example.test"
FORM = "application/x-www-form-urlencoded"
GOOD = "https://" + HOST


def form_headers(**extra: str) -> dict[str, str]:
    h = {"Content-Type": FORM, "Origin": GOOD, "Sec-Fetch-Site": "same-origin"}
    h.update(extra)
    return h


def json_headers(**extra: str) -> dict[str, str]:
    h = {"Content-Type": "application/json", "Origin": GOOD}
    h.update(extra)
    return h


def form(headers: dict[str, str] | list[tuple[str, str]]) -> Refusal | None:
    return state_change_refusal("POST", headers, HOST, mode="form")


def js(headers: dict[str, str] | list[tuple[str, str]]) -> Refusal | None:
    return state_change_refusal("POST", headers, HOST, mode="json")


FORM_CASES = [
    ("foreign origin", form_headers(Origin="https://evil.example"), 403),
    ("null origin", form_headers(Origin="null"), 403),
    ("other port", form_headers(Origin=GOOD + ":8443"), 403),
    ("subdomain", form_headers(Origin="https://evil." + HOST), 403),
    ("cross-site fetch", form_headers(**{"Sec-Fetch-Site": "cross-site"}), 403),
    ("same-site fetch", form_headers(**{"Sec-Fetch-Site": "same-site"}), 403),
    (
        "foreign origin with same-origin fetch",
        form_headers(Origin="https://evil.example", **{"Sec-Fetch-Site": "same-origin"}),
        403,
    ),
    ("both headers missing", {"Content-Type": FORM}, 403),
    ("json content type", form_headers(**{"Content-Type": "application/json"}), 415),
    ("no content type", form_headers(**{"Content-Type": ""}), 415),
    ("text/plain", form_headers(**{"Content-Type": "text/plain"}), 415),
    ("multipart", form_headers(**{"Content-Type": "multipart/form-data; boundary=x"}), 415),
    ("application/jsonx", form_headers(**{"Content-Type": "application/jsonx"}), 415),
    ("oversized json is 415 not 413", form_headers(**{"Content-Type": "application/json", "Content-Length": "4097"}), 415),
    (
        "foreign origin with json body",
        form_headers(Origin="https://evil.example", **{"Content-Type": "application/json"}),
        403,
    ),
    ("over the cap", form_headers(**{"Content-Length": str(BODY_CAP + 1)}), 413),
    ("garbled content length", form_headers(**{"Content-Length": "12x"}), 400),
]


@pytest.mark.parametrize(("name", "headers", "want"), FORM_CASES, ids=[c[0] for c in FORM_CASES])
def test_form_guard_refusals(name: str, headers: dict[str, str], want: int) -> None:
    r = form(headers)
    assert r is not None
    assert r.status == want


def test_form_guard_passes_same_origin_and_origin_without_fetch_metadata() -> None:
    assert form(form_headers()) is None
    assert form({"Content-Type": FORM, "Origin": GOOD}) is None
    assert form({"Content-Type": FORM, "Origin": GOOD}) is None  # no Content-Length (chunked): the stream cap decides


def test_form_guard_body_cap_boundary() -> None:
    assert form(form_headers(**{"Content-Length": str(BODY_CAP)})) is None
    r = form(form_headers(**{"Content-Length": str(BODY_CAP + 1)}))
    assert r is not None and r.status == 413


def test_form_guard_origin_and_fetch_site_edge_cases() -> None:
    base = [("Content-Type", FORM)]
    two_one_foreign = base + [("Origin", GOOD), ("Origin", "https://evil.example")]
    assert form(two_one_foreign) is not None and form(two_one_foreign).status == 403  # type: ignore[union-attr]
    assert form(base + [("Origin", GOOD), ("Origin", GOOD)]) is None
    for v in ("Same-Origin", "SAME-ORIGIN", "same-origin "):
        r = form(base + [("Origin", GOOD), ("Sec-Fetch-Site", v)])
        assert r is not None and r.status == 403, v
    # An upper-case Host never equals the browser's lower-case Origin: refused (fail closed).
    r = state_change_refusal("POST", form_headers(), HOST.upper(), mode="form")
    assert r is not None and r.status == 403


def test_form_guard_header_names_are_case_insensitive() -> None:
    assert form({"content-type": FORM, "origin": GOOD, "sec-fetch-site": "same-origin"}) is None


def test_form_guard_codes_are_fixed_text() -> None:
    assert form(form_headers(Origin="null")) == Refusal(403, "forbidden")
    assert form(form_headers(**{"Content-Type": ""})) == Refusal(415, "unsupported_media_type")
    assert form(form_headers(**{"Content-Length": "5000"})) == Refusal(413, "too_large")


# Content types the json guard (go-react stateChanging) accepts or refuses.
@pytest.mark.parametrize(
    ("content_type", "ok"),
    [
        ("application/json", True),
        ("application/json; charset=utf-8", True),
        ("Application/JSON", True),
        ("text/plain", False),
        (FORM, False),
        ("application/jsonx", False),
        ("multipart/form-data; boundary=x", False),
        ("application/json; charset", False),
        ("application/json;", True),
        ("application/json; a=1; a=2", False),
        ("", False),
    ],
)
def test_json_guard_media_types(content_type: str, ok: bool) -> None:
    r = js(json_headers(**{"Content-Type": content_type}))
    assert (r is None) is ok
    if not ok:
        assert r == Refusal(415, "unsupported_media_type")


def test_json_guard_never_refuses_a_request_without_origin() -> None:
    assert js({"Content-Type": "application/json"}) is None


def test_json_guard_cross_site() -> None:
    for h in (
        json_headers(Origin="https://evil.example"),
        json_headers(Origin="null"),
        json_headers(Origin=GOOD + ":8443"),
        json_headers(Origin="https://evil." + HOST),
        json_headers(**{"Sec-Fetch-Site": "cross-site"}),
    ):
        assert js(h) == Refusal(403, "cross_site")
    # same-site is not cross-site for json mode (Go only refuses "cross-site")
    assert js(json_headers(**{"Sec-Fetch-Site": "same-site"})) is None


def test_json_guard_order_is_403_then_415_then_413() -> None:
    big = {"Content-Length": "9999"}
    assert js(json_headers(Origin="https://evil.example", **{"Content-Type": "text/plain"}, **big)) == Refusal(403, "cross_site")
    assert js(json_headers(**{"Content-Type": "text/plain"}, **big)) == Refusal(415, "unsupported_media_type")
    assert js(json_headers(**big)) == Refusal(413, "too_large")


def test_json_guard_body_cap_boundary() -> None:
    assert js(json_headers(**{"Content-Length": str(BODY_CAP)})) is None
    assert js(json_headers(**{"Content-Length": str(BODY_CAP + 1)})) == Refusal(413, "too_large")


def test_content_length_edge_cases() -> None:
    huge = {"Content-Length": "9" * 5000}  # int() alone would raise past 4300 digits
    assert form(form_headers(**huge)) == Refusal(413, "too_large")
    assert js(json_headers(**huge)) == Refusal(413, "too_large")
    assert js(json_headers(**{"Content-Length": "0004096"})) is None
    assert js(json_headers(**{"Content-Length": "12x"})) == Refusal(400, "bad_request")
    assert js(json_headers(**{"Content-Length": "-1"})) == Refusal(400, "bad_request")


def test_json_guard_repeated_origin_and_methods() -> None:
    base = [("Content-Type", "application/json")]
    r = js(base + [("Origin", GOOD), ("Origin", "https://evil.example")])
    assert r == Refusal(403, "cross_site")
    assert js(base + [("Origin", GOOD), ("Origin", GOOD)]) is None
    for method in ("PUT", "DELETE", "PATCH"):
        r = state_change_refusal(method, json_headers(Origin="null"), HOST, mode="json")
        assert r == Refusal(403, "cross_site"), method
    for method in ("GET", "HEAD", "OPTIONS"):
        assert state_change_refusal(method, json_headers(Origin="null"), HOST, mode="json") is None


def test_empty_origin_value_is_refused() -> None:
    # Fail closed: a present but empty Origin is not https://<Host>.
    assert js(json_headers(Origin="")) == Refusal(403, "cross_site")


def test_safe_methods_are_not_guarded_and_unknown_mode_fails_closed() -> None:
    assert state_change_refusal("GET", {}, HOST, mode="form") is None
    r = state_change_refusal("POST", json_headers(), HOST, mode="xml")  # type: ignore[arg-type]
    assert r is not None and r.status == 403
