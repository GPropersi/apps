"""Ports go-htmx static_test.go: the committed assets are served with `no-cache`, a strong sha256 ETag and 304."""

import hashlib

import pytest

from fakes import EMAIL
from harness import STATIC_DIR, Harness

ASSETS = ["htmx.min.js", "app.js", "app.css", "favicon.svg"]


@pytest.mark.parametrize("name", ASSETS)
def test_static_serves_with_an_etag_and_answers_304(name):
    hn = Harness()
    rec = hn.get(f"/static/{name}")
    assert rec.status_code == 200
    assert rec.headers["Cache-Control"] == "no-cache"
    etag = rec.headers["ETag"]
    assert etag == '"' + hashlib.sha256((STATIC_DIR / name).read_bytes()).hexdigest() + '"'  # strong, not W/
    again = hn.get(f"/static/{name}", headers={"If-None-Match": etag})
    assert again.status_code == 304 and again.get_data() == b"" and again.headers["ETag"] == etag
    assert again.headers["Cache-Control"] == "no-cache"
    assert hn.get(f"/static/{name}", headers={"If-None-Match": '"other"'}).status_code == 200
    assert hn.get(f"/static/{name}", headers={"If-None-Match": "*"}).status_code == 304


@pytest.mark.parametrize(
    ("name", "kind"),
    [("htmx.min.js", "javascript"), ("app.js", "javascript"), ("app.css", "text/css"), ("favicon.svg", "image/svg+xml")],
)
def test_static_content_types(name, kind):
    assert kind in Harness().get(f"/static/{name}").headers["Content-Type"]


def test_static_head_works_and_has_the_etag():
    hn = Harness()
    rec = hn.open("HEAD", "/static/app.css")
    assert rec.status_code == 200 and rec.get_data() == b"" and rec.headers["ETag"].startswith('"')


@pytest.mark.parametrize(
    "path",
    ["/static/nope.js", "/static/", "/static", "/static/a/b.js", "/static/../app.js", "/static/%2e%2e/x", "/static/..", "/static/%2e%2e", "/static/."],
)
def test_unknown_names_nested_paths_and_traversal_are_a_text_plain_404(path):
    rec = Harness().get(path)
    assert rec.status_code == 404
    assert rec.headers["Content-Type"].startswith("text/plain") and rec.get_data(as_text=True) == "not found\n"
    assert "X-App-Fragment" not in rec.headers and "HX-Retarget" not in rec.headers


def test_a_nested_path_never_serves_a_file_from_a_subdirectory(tmp_path):
    (tmp_path / "sub").mkdir()
    (tmp_path / "sub" / "x.js").write_text("secret", encoding="utf-8")
    hn = Harness(static_dir=tmp_path)
    assert hn.get("/static/sub/x.js").status_code == 404
    assert hn.get("/static/sub").status_code == 404  # a directory is a 404 too


def test_there_is_exactly_one_static_rule_and_flasks_own_is_off():
    hn = Harness(probe=False)
    rules = [r for r in hn.app.url_map.iter_rules() if r.rule.startswith("/static")]
    assert [r.rule for r in rules] == ["/static/<name>"]
    assert hn.app.static_folder is None and hn.app.has_static_folder is False


def test_a_missing_static_dir_is_a_404_not_a_crash():
    assert Harness(static_dir=None).get("/static/app.css").status_code == 404


def test_static_is_behind_access_with_no_member_row_and_no_no_store():
    hn = Harness()
    rec = hn.get("/static/app.css", auth=False)
    assert rec.status_code == 401
    ok = hn.get("/static/app.css")
    assert ok.status_code == 200 and ok.headers["Cache-Control"] == "no-cache"
    assert hn.db.checkouts == 0 and hn.db.members == set()
    # The wrong-method reply on static is a gated 405, so it is no-store and still records nothing.
    wrong = hn.open("POST", "/static/app.css")
    assert wrong.status_code == 405 and wrong.headers["Cache-Control"] == "no-store"
    assert EMAIL not in hn.db.members


def test_vendored_htmx_matches_versions():
    versions = (STATIC_DIR / "VERSIONS").read_text(encoding="utf-8").strip().splitlines()
    js = (STATIC_DIR / "htmx.min.js").read_bytes()
    found = False
    for line in versions:
        fields = line.split()
        if len(fields) == 4 and fields[0] == "htmx" and fields[2] == "sha256":
            found = True
            assert hashlib.sha256(js).hexdigest() == fields[3], "re-download the exact release and update VERSIONS"
            assert f'version:"{fields[1]}"'.encode() in js
    assert found, "VERSIONS has no `htmx <version> sha256 <hex>` line"


def test_app_js_is_served_no_cache():
    rec = Harness().get("/static/app.js")
    assert rec.status_code == 200 and rec.headers["Cache-Control"] == "no-cache"
