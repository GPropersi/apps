"""The package is copied byte-for-byte into every app, so it stays framework-neutral and never names a template.

Mirrors go-react layout_test.go. The needles are assembled from parts so this file does not contain them either.
"""

import ast
import re
from pathlib import Path

PKG = Path(__file__).resolve().parent.parent
FORBIDDEN_MODULES = {"fastapi", "starlette", "flask", "jinja2", "app"}
PLACEHOLDER_RE = re.compile("tmpl" + r".?(go.?react|go.?htmx|fastapi.?react|flask|node.?hono)")
DEV_NEEDLE = "ACCESS_" + "DEV_EMAIL"


def _py_files():
    files = sorted(PKG.rglob("*.py"))
    assert files, "no files were checked"
    return files


def forbidden_imports(source: str) -> list[str]:
    """Top-level modules imported by `source` that are not allowed (exactly `app`, never `appplatform`)."""
    bad = []
    for node in ast.walk(ast.parse(source)):
        if isinstance(node, ast.Import):
            tops = [a.name.split(".")[0] for a in node.names]
        elif isinstance(node, ast.ImportFrom):
            tops = [] if node.level or not node.module else [node.module.split(".")[0]]
        else:
            continue
        bad.extend(t for t in tops if t in FORBIDDEN_MODULES)
    return bad


def test_no_framework_or_app_imports():
    for path in _py_files():
        assert forbidden_imports(path.read_text(encoding="utf-8")) == [], str(path)


def test_import_scan_catches_planted_imports():
    assert forbidden_imports("import flask\n") == ["flask"]
    assert forbidden_imports("from fastapi.responses import X\n") == ["fastapi"]
    assert forbidden_imports("from app.main import x\n") == ["app"]
    assert forbidden_imports("import jinja2.ext\n") == ["jinja2"]
    assert forbidden_imports("def f():\n    import starlette\n") == ["starlette"]
    # appplatform is not app.
    assert forbidden_imports("from appplatform import config\nimport appplatform.zone\n") == []


def test_never_reads_the_dev_identity():
    for path in _py_files():
        assert DEV_NEEDLE not in path.read_text(encoding="utf-8"), str(path)


def test_never_names_a_template_placeholder():
    for path in _py_files():
        assert PLACEHOLDER_RE.search(path.read_text(encoding="utf-8")) is None, str(path)
    # Testdata and other non-Python files too.
    for path in sorted(PKG.rglob("*")):
        if path.is_file() and path.suffix != ".pyc":
            assert PLACEHOLDER_RE.search(path.read_text(encoding="utf-8", errors="replace")) is None, str(path)


def test_placeholder_scan_catches_a_planted_name():
    assert PLACEHOLDER_RE.search("tmpl" + "flask") is not None
    assert PLACEHOLDER_RE.search("tmpl" + "_fastapi_react") is not None
    assert PLACEHOLDER_RE.search("template") is None
