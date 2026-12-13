"""Live tests for enqueue.py against a real Redis (twins of enqueue_live_test.go).

They need a Redis with an app ACL user scoped to ~<app>:* (the rule new-db.sh applies), and skip unless TLIVE_ADDR is
set. The template image test starts that Redis and exports:

    TLIVE_ADDR         host:port of Redis
    TLIVE_ADMIN_PW     password of the `admin` user (inspection and cleanup only)
    TLIVE_APP          the app name (the key prefix is "<app>:")
    TLIVE_APP_PW       password of the app's Redis user, whose name equals the app name
    TLIVE_ALLOW_FLUSH  must be 1: the tests FLUSHALL, so only ever point them at a throwaway Redis

Run: pytest -m live appplatform/tests
"""

import json
import os
import re

import pytest
import redis

from appplatform.enqueue import MAX_QUEUE_LEN, Enqueuer, QueueFull

pytestmark = [
    pytest.mark.live,
    pytest.mark.skipif(not os.environ.get("TLIVE_ADDR"), reason="TLIVE_ADDR is not set: the image test runs these"),
]

JOB_RE = re.compile(r"^[a-z][a-z0-9_-]{0,62}$")
RFC3339_Z_RE = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$")


def _env(key):
    value = os.environ.get(key)
    if not value:
        pytest.fail(f"{key} is not set: run these tests through the template image test")
    return value


def _client(user, password):
    host, _, port = _env("TLIVE_ADDR").rpartition(":")
    pool = redis.ConnectionPool(
        host=host, port=int(port), username=user, password=password, max_connections=2, protocol=2, retry=None,
        socket_connect_timeout=2, socket_timeout=5, lib_name=None, lib_version=None,
        decode_responses=True,  # on the pool: redis.Redis ignores decode_responses when it is handed a connection_pool
    )
    return redis.Redis(connection_pool=pool)


@pytest.fixture
def app():
    return _env("TLIVE_APP")


@pytest.fixture
def admin():
    if os.environ.get("TLIVE_ALLOW_FLUSH") != "1":
        pytest.fail("these tests run FLUSHALL on TLIVE_ADDR: set TLIVE_ALLOW_FLUSH=1 only for a throwaway Redis")
    client = _client("admin", _env("TLIVE_ADMIN_PW"))
    client.flushall()
    yield client
    client.flushall()
    client.close()


@pytest.fixture
def make_enqueuer(app):
    clients = []

    def make(prefix, *jobs):
        client = _client(app, _env("TLIVE_APP_PW"))
        clients.append(client)
        return Enqueuer(client, prefix, jobs), client

    yield make
    for client in clients:
        client.close()


def test_live_lpush_lands_in_the_app_queue_only(app, admin, make_enqueuer):
    e, _ = make_enqueuer(app + ":", "add-note")
    job_id = e.enqueue("add-note", {"title": "x"})
    assert admin.keys("*") == [app + ":jobs:queue"]
    items = admin.lrange(app + ":jobs:queue", 0, -1)
    assert len(items) == 1
    # The runner's validator rules (platform/jobs/internal/queue/envelope.go): 26-char id of [0-9A-Za-z], a job matching
    # the name regex, payload present, an RFC3339 UTC enqueued_at, v == 1.
    env = json.loads(items[0])
    assert env["v"] == 1 and env["id"] == job_id and len(env["id"]) == 26
    assert JOB_RE.match(env["job"]) is not None and env["payload"] == {"title": "x"}
    assert RFC3339_Z_RE.match(env["enqueued_at"]) is not None


def test_live_full_queue_refuses_at_1000(app, admin, make_enqueuer):
    admin.lpush(app + ":jobs:queue", *["x"] * MAX_QUEUE_LEN)
    e, _ = make_enqueuer(app + ":", "add-note")
    with pytest.raises(QueueFull):
        e.enqueue("add-note")
    assert admin.llen(app + ":jobs:queue") == MAX_QUEUE_LEN


def test_live_enqueue_unique_queues_once_and_keeps_keys_in_the_prefix(app, admin, make_enqueuer):
    e, _ = make_enqueuer(app + ":", "add-note")
    job_id = e.enqueue_unique("add-note", "rem-1:2026", 3600)
    assert job_id
    assert e.enqueue_unique("add-note", "rem-1:2026", 3600) is None
    assert admin.llen(app + ":jobs:queue") == 1
    key = app + ":jobs:dedupe:add-note:rem-1:2026"
    assert admin.get(key) == job_id
    assert 0 < admin.ttl(key) <= 3600
    # An enqueuer on another prefix is refused by the ACL (already at the LLEN room check, before any SET), and a
    # refused call must leave nothing behind.
    other, _ = make_enqueuer("zz" + app + ":", "add-note")
    with pytest.raises(redis.exceptions.NoPermissionError, match="No permissions"):
        other.enqueue_unique("add-note", "k", 3600)
    assert admin.keys("zz*") == []
    # The app's ACL must permit both commands enqueue_unique issues on the dedupe key, and refuse them outside the prefix.
    _, client = make_enqueuer(app + ":", "add-note")
    assert client.set(app + ":jobs:dedupe:x", "id", nx=True, ex=60)
    client.delete(app + ":jobs:dedupe:x")
    with pytest.raises(redis.exceptions.NoPermissionError, match="No permissions"):
        client.delete("zz" + app + ":jobs:dedupe:x")
    with pytest.raises(redis.exceptions.NoPermissionError, match="No permissions"):
        client.set("zz" + app + ":jobs:dedupe:x", "id", nx=True, ex=60)


def test_live_noperm_outside_the_prefix(app, admin, make_enqueuer):
    # An enqueuer pointed at another app's prefix: the ACL must refuse. redis-py parses the NOPERM code away into
    # NoPermissionError, whose text is "No permissions to ...".
    e, _ = make_enqueuer("zz" + app + ":", "add-note")
    with pytest.raises(redis.exceptions.NoPermissionError, match="No permissions"):
        e.enqueue("add-note")
    assert admin.keys("*") == []
