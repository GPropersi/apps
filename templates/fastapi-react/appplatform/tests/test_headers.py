"""Security header values, from go-react `cspValue` and go-htmx `cspValue` (and its server_test csp constant)."""

from appplatform.headers import SECURITY_HEADERS_HTMX_APP, SECURITY_HEADERS_JSON_APP

CSP_JSON = "default-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'"


def test_json_app_headers() -> None:
    assert dict(SECURITY_HEADERS_JSON_APP) == {
        "Content-Security-Policy": CSP_JSON,
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "same-origin",
    }


def test_htmx_app_headers_add_form_action() -> None:
    h = dict(SECURITY_HEADERS_HTMX_APP)
    assert h["Content-Security-Policy"] == CSP_JSON + "; form-action 'self'"
    assert h["X-Content-Type-Options"] == "nosniff"
    assert h["Referrer-Policy"] == "same-origin"
    assert len(SECURITY_HEADERS_HTMX_APP) == 3


def test_no_header_repeats() -> None:
    for table in (SECURITY_HEADERS_JSON_APP, SECURITY_HEADERS_HTMX_APP):
        assert len({k for k, _ in table}) == len(table)
