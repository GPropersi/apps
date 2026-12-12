"""Security headers both templates send on every response (port of `securityHeaders` in go-react and go-htmx)."""

_CSP_JSON_APP = "default-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'"
_CSP_HTMX_APP = _CSP_JSON_APP + "; form-action 'self'"

SECURITY_HEADERS_JSON_APP: tuple[tuple[str, str], ...] = (
    ("Content-Security-Policy", _CSP_JSON_APP),
    ("X-Content-Type-Options", "nosniff"),
    ("Referrer-Policy", "same-origin"),
)

SECURITY_HEADERS_HTMX_APP: tuple[tuple[str, str], ...] = (
    ("Content-Security-Policy", _CSP_HTMX_APP),
    ("X-Content-Type-Options", "nosniff"),
    ("Referrer-Policy", "same-origin"),
)
