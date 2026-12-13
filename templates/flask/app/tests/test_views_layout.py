"""Ports go-htmx views_test.go: the page head is CSP-safe, the htmx-config is pinned, the title and email are escaped."""

import html
import json
import re

import pytest

from app import run
from app.views import HTMX_CONFIG
from harness import Harness

# The Contracts string for the htmx responseHandling array, exactly (go-htmx views_test.go `wantResponseHandling`).
WANT_RESPONSE_HANDLING = (
    '[{"code":"204","swap":false},{"code":"2..","swap":true},{"code":"40[13]","swap":false,"error":true},'
    '{"code":"41[35]","swap":false,"error":true},{"code":"4..","swap":true,"error":false},'
    '{"code":"500","swap":true,"error":false},{"code":"...","swap":false,"error":true}]'
)
META_CONFIG = re.compile(r'<meta name="htmx-config" content="([^"]*)"')
INLINE_SCRIPT = re.compile(r"<script(\s[^>]*)?>")
STYLE_ATTR = re.compile(r"\sstyle\s*=")


def get_page(hn: Harness | None = None, headers: dict[str, str] | None = None) -> str:
    rec = (hn or Harness()).get("/", headers=headers)
    assert rec.status_code == 200
    assert rec.headers["Content-Type"].startswith("text/html")
    assert rec.headers["Cache-Control"] == "no-store"
    return rec.get_data(as_text=True)


def test_the_page_head_is_csp_safe():
    body = get_page()
    for match in INLINE_SCRIPT.finditer(body):
        assert " src=" in match.group(0), f"inline script tag {match.group(0)!r}"
    assert not STYLE_ATTR.search(body) and "<style" not in body
    for want in [
        '<link rel="stylesheet" href="/static/app.css">',
        '<link rel="icon" href="/static/favicon.svg" type="image/svg+xml">',
        '<script src="/static/htmx.min.js" defer></script>',
        '<script src="/static/app.js" defer></script>',
        '<div id="page-alert" role="alert"></div>',
        'href="/cdn-cgi/access/logout"',
        "Signs you out of all family apps",
    ]:
        assert want in body, want


def test_htmx_config_keys_and_response_handling_are_pinned():
    match = META_CONFIG.search(get_page())
    assert match is not None
    cfg = json.loads(html.unescape(match.group(1)))
    assert len(cfg) == 7
    assert {k: v for k, v in cfg.items() if k != "responseHandling"} == {
        "includeIndicatorStyles": False, "allowEval": False, "allowScriptTags": False, "selfRequestsOnly": True,
        "historyCacheSize": 0, "refreshOnHistoryMiss": True,
    }
    assert json.dumps(cfg["responseHandling"], separators=(",", ":")) == WANT_RESPONSE_HANDLING
    assert html.unescape(match.group(1)) == HTMX_CONFIG


def test_the_htmx_config_constant_is_go_htmxs_string_exactly():
    # The same text as `HTMXConfig` in go-htmx views/layout.templ, assembled from the pinned responseHandling above.
    assert HTMX_CONFIG == (
        '{"includeIndicatorStyles":false,"allowEval":false,"allowScriptTags":false,"selfRequestsOnly":true,'
        '"historyCacheSize":0,"refreshOnHistoryMiss":true,"responseHandling":' + WANT_RESPONSE_HANDLING + "}"
    )


def matches(pattern: str, status: str) -> bool:
    """One responseHandling pattern the way htmx applies it: anchored, "." is one digit, "[13]" a class."""
    return re.fullmatch(pattern.replace(".", "[0-9]"), status) is not None


@pytest.mark.parametrize(
    ("status", "swap", "err"),
    [
        ("200", True, False), ("204", False, False), ("401", False, True), ("403", False, True), ("413", False, True),
        ("415", False, True), ("404", True, False), ("405", True, False), ("409", True, False), ("422", True, False),
        ("429", True, False), ("500", True, False), ("502", False, True), ("504", False, True),
    ],
)
def test_the_response_handling_table(status, swap, err):
    rules = json.loads(WANT_RESPONSE_HANDLING)
    rule = next((r for r in rules if matches(r["code"], status)), None)
    assert rule is not None, f"status {status} matches no rule"
    assert (rule["swap"], rule.get("error", False)) == (swap, err)


def test_the_title_and_heading_are_the_display_name():
    hn = Harness(display_name="Family Pantry")
    body = get_page(hn)
    assert "<title>Family Pantry</title>" in body and "<h1>Family Pantry</h1>" in body
    assert "shortname" not in get_page(Harness(display_name="Family Pantry", declared_app=run.DeclaredApp("shortname", False, "")))


def test_the_email_and_display_name_are_escaped():
    hn = Harness(display_name="<i>App</i>", verifier=type("V", (), {"verify": lambda self, token: "<b>me</b>@example.test"})())
    body = get_page(hn)
    assert "<b>" not in body and "<i>" not in body
    assert "&lt;b&gt;me&lt;/b&gt;@example.test" in body and "&lt;i&gt;App&lt;/i&gt;" in body


def test_the_template_never_marks_user_data_safe():
    template = (run.APP_ROOT / "app" / "templates" / "layout.html").read_text(encoding="utf-8")
    assert "|safe" not in template and "autoescape false" not in template


def test_display_name_comes_from_app_yaml(tmp_path):
    path = tmp_path / "app.yaml"
    path.write_text("schema_version: 1\nname: shortname\ndisplay_name: Family Pantry\n", encoding="utf-8")
    assert run.display_name(path) == "Family Pantry"
    path.write_text("name: shortname\ndisplay_name: '  '\n", encoding="utf-8")
    assert run.display_name(path) == "shortname"
    path.write_text("jobs: []\n", encoding="utf-8")
    assert run.display_name(path) == "App"
    for broken in (": : :", "- a\n- b\n", ""):
        path.write_text(broken, encoding="utf-8")
        assert run.display_name(path) == "App"
    assert run.display_name(tmp_path / "missing.yaml") == "App"


def test_a_title_is_set_by_default():
    body = get_page(Harness())
    assert "<title>" in body and "<title></title>" not in body
