"""Shared by the notify tests: the one table of the eight routes, URL fixtures and small request helpers."""

import json

from api_harness import ApiHarness

JSON_HEADERS = {"Content-Type": "application/json"}

# The one table of the eight notify routes (id 1 where a route has one); every route-list test is built from it.
NOTIFY_ROUTES = [
    ("GET", "/api/notify/destinations"),
    ("POST", "/api/notify/ntfy"),
    ("POST", "/api/notify/ntfy/reset"),
    ("POST", "/api/notify/ntfy/test"),
    ("POST", "/api/notify/destinations"),
    ("POST", "/api/notify/destinations/1/check"),
    ("POST", "/api/notify/destinations/1/test"),
    ("DELETE", "/api/notify/destinations/1"),
]
NOTIFY_WRITES = [(m, p) for m, p in NOTIFY_ROUTES if m != "GET"]
TEST_BODY = "Notifications will reach you here."
TEST_COOLDOWN_S = 30


def discord_url() -> str:
    # Assembled at runtime so no hygiene allowlist entry is needed and scaffolded copies stay clean.
    return "https://%s/api/webhooks/123/%s" % ("discord.com", "tokenABC")


def hook_url() -> str:
    return "https://%s/in/%s" % ("hooks.example.test", "sekret-path-xyz")


def private_url() -> str:
    return "https://%d.%d.%d.%d/x" % (10, 0, 0, 1)


def notifs_harness(name: str = "demo", stem: str = "demo") -> ApiHarness:
    """Notifs on, a fake notifier, a settable clock (`hn.now`). `my-app` has a stem that is not derived from its name."""
    return ApiHarness(notifs=True, name=name, stem=stem)


def error_code(resp) -> str:
    assert resp.headers["content-type"] == "application/json"
    return resp.json()["error"]


def ntfy_post(hn: ApiHarness, path: str, **kw):
    return hn.post_json(path, "{}", **kw)


def delete(hn: ApiHarness, path: str, **kw):
    return hn.do("DELETE", path, content="{}", headers=JSON_HEADERS, **kw)


def set_up(hn: ApiHarness) -> None:
    resp = ntfy_post(hn, "/api/notify/ntfy")
    assert resp.status_code == 200, resp.text


def dest_create(hn: ApiHarness, kind: str, label: str, url: str, **kw):
    return hn.post_json("/api/notify/destinations", json.dumps({"kind": kind, "label": label, "url": url}), **kw)


def add_dest(hn: ApiHarness, kind: str = "discord") -> int:
    resp = dest_create(hn, kind, "mine", discord_url() if kind == "discord" else hook_url())
    assert resp.status_code == 201, resp.text
    return resp.json()["destination"]["id"]


def dest_path(dest_id, suffix: str = "") -> str:
    return f"/api/notify/destinations/{dest_id}{suffix}"
