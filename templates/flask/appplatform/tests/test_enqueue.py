"""Tests for enqueue.py and ulid.py (twins of enqueue_test.go). The fake Redis records every command so "before any Redis
command" and "only these keys" are provable; fakeredis is deliberately not used."""

import json
import re
from dataclasses import fields
from datetime import datetime, timezone
from types import SimpleNamespace

import pytest

from appplatform import ulid
from appplatform.config import Config, ConfigError
from appplatform.enqueue import (
    MAX_ENVELOPE_BYTES,
    MAX_QUEUE_LEN,
    EnqueueError,
    Enqueuer,
    EnvelopeTooLarge,
    InvalidDedupeKey,
    QueueFull,
    UndeclaredJob,
    new_redis,
)

ULID_RE = re.compile(r"^[0-9A-HJKMNP-TV-Z]{26}$")
JOB_RE = re.compile(r"^[a-z][a-z0-9_-]{0,62}$")
QUEUE = "myapp:jobs:queue"
DEDUPE = "myapp:jobs:dedupe:add-note:rem-1"
HOUR = 3600


class FakeRedis:
    def __init__(self, llen=0, llen_err=None, push_err=None, set_err=None, del_err=None):
        self.llen_value = llen
        self.llen_err = llen_err
        self.push_err = push_err
        self.set_err = set_err
        self.del_err = del_err
        self.commands: list[str] = []
        self.pushed: dict[str, list[bytes]] = {}
        self.keys: dict[str, str] = {}
        self.ttls: dict[str, int] = {}

    def llen(self, name):
        self.commands.append("LLEN " + name)
        if self.llen_err:
            raise self.llen_err
        return self.llen_value

    def lpush(self, name, *values):
        self.commands.append("LPUSH " + name)
        if self.push_err:
            raise self.push_err
        for v in values:
            assert isinstance(v, bytes)
            self.pushed.setdefault(name, []).append(v)
        return len(self.pushed[name])

    def set(self, name, value, *, nx, ex):
        assert nx is True
        self.commands.append("SETNX " + name)
        if self.set_err:
            raise self.set_err
        if name in self.keys:
            return None
        self.keys[name] = value
        self.ttls[name] = ex
        return True

    def delete(self, *names):
        for n in names:
            self.commands.append("DEL " + n)
            self.keys.pop(n, None)
        if self.del_err:
            raise self.del_err
        return len(names)


def clock():
    return datetime(2026, 11, 8, 12, 30, 45, tzinfo=timezone.utc)


def make(f, declared=("add-note", "other-job")):
    return Enqueuer(f, "myapp:", declared, now=clock)


def test_conformance_07_oversize_enqueue_is_refused_and_writes_nothing():
    f = FakeRedis()
    with pytest.raises(EnvelopeTooLarge):
        make(f).enqueue("add-note", "a" * MAX_ENVELOPE_BYTES)
    assert f.commands == []

    def fits(n):
        g = FakeRedis()
        try:
            make(g).enqueue("add-note", "a" * n)
        except EnvelopeTooLarge:
            assert g.commands == []
            return False
        return True

    lo, hi = 0, MAX_ENVELOPE_BYTES
    while lo < hi:
        mid = (lo + hi + 1) // 2
        if fits(mid):
            lo = mid
        else:
            hi = mid - 1
    g = FakeRedis()
    make(g).enqueue("add-note", "a" * lo)
    # Exactly 65536 UTF-8 bytes is accepted, one more is refused.
    assert len(g.pushed[QUEUE][0]) == MAX_ENVELOPE_BYTES
    assert not fits(lo + 1)


def test_oversize_is_measured_in_utf8_bytes_not_characters():
    f = FakeRedis()
    with pytest.raises(EnvelopeTooLarge):
        make(f).enqueue("add-note", "é" * (MAX_ENVELOPE_BYTES // 2))
    assert f.commands == []


def test_conformance_08_full_queue_is_refused_and_writes_nothing():
    for n, want_full in {999: False, 1000: True, 1001: True}.items():
        f = FakeRedis(llen=n)
        if want_full:
            with pytest.raises(QueueFull):
                make(f).enqueue("add-note")
            assert f.pushed == {}, n
        else:
            make(f).enqueue("add-note")
            assert len(f.pushed[QUEUE]) == 1
    assert MAX_QUEUE_LEN == 1000


def test_conformance_09_undeclared_job_is_refused_before_any_redis_command():
    f = FakeRedis()
    with pytest.raises(UndeclaredJob):
        make(f).enqueue("nope", {"a": 1})
    assert f.commands == []


def test_conformance_10_redis_errors_surface():
    cases = {
        "OOM on LPUSH": FakeRedis(push_err=RuntimeError("OOM command not allowed when used memory > 'maxmemory'")),
        "NOPERM on LPUSH": FakeRedis(push_err=RuntimeError("NOPERM this user has no permissions to access one of the keys")),
        "NOPERM on LLEN": FakeRedis(llen_err=RuntimeError("NOPERM this user has no permissions to run the 'llen' command")),
        "connection": FakeRedis(llen_err=ConnectionError("connection refused")),
    }
    for name, f in cases.items():
        with pytest.raises(Exception) as info:
            make(f).enqueue("add-note")
        keyword = name.split()[0]
        if keyword != "connection":
            assert keyword in str(info.value), name
        assert f.pushed == {}, name
    cause = RuntimeError("OOM x")
    with pytest.raises(RuntimeError) as info:
        make(FakeRedis(push_err=cause)).enqueue("add-note")
    assert info.value is cause


def test_conformance_11_envelope_shape():
    for payload_text, value in [('{"title":"hi"}', {"title": "hi"}), ("null", None), ("[1,2]", [1, 2])]:
        f = FakeRedis()
        job_id = make(f).enqueue("add-note", value)
        items = f.pushed[QUEUE]
        assert len(items) == 1
        body = items[0].decode("utf-8")
        assert body == (
            '{"v":1,"id":"' + job_id + '","job":"add-note","payload":' + payload_text
            + ',"enqueued_at":"2026-11-08T12:30:45Z"}'
        )
        env = json.loads(body)
        assert list(env) == ["v", "id", "job", "payload", "enqueued_at"]
        assert env["v"] == 1
        assert env["id"] == job_id
        assert ULID_RE.match(job_id) is not None
        # The id's timestamp part comes from the injected clock (2026-11-08T12:30:45Z), not the wall clock.
        assert job_id[:10] == ulid.new(1_794_141_045_000)[:10]
        assert JOB_RE.match(env["job"]) is not None


def test_envelope_bytes_equal_the_go_helper_for_html_and_non_ascii():
    # Go: json encoder with SetEscapeHTML(false); fixture asserted literally (the id is the only varying part).
    f = FakeRedis()
    job_id = make(f).enqueue("add-note", {"t": "<a href=\"x\">&</a> é 日本 \u2028"})
    want = (
        '{"v":1,"id":"' + job_id + '","job":"add-note","payload":{"t":"<a href=\\"x\\">&</a> é 日本 \\u2028"},'
        '"enqueued_at":"2026-11-08T12:30:45Z"}'
    )
    assert f.pushed[QUEUE][0] == want.encode("utf-8")


def test_html_characters_are_not_escaped_so_the_size_matches_the_runner():
    f = FakeRedis()
    make(f).enqueue("add-note", "<" * 60000)
    assert "<" * 100 in f.pushed[QUEUE][0].decode("utf-8")


def test_each_enqueue_gets_a_new_id():
    f = FakeRedis()
    e = make(f)
    a, b = e.enqueue("add-note"), e.enqueue("add-note")
    assert a and a != b


def test_conformance_12_no_key_outside_the_prefix_is_written():
    f = FakeRedis()
    e = make(f)
    for job in ("add-note", "other-job"):
        e.enqueue(job)
    e.enqueue_unique("add-note", "k1", HOUR)
    e.enqueue_unique("other-job", "k2", HOUR)
    for c in f.commands:
        assert c.endswith(" " + QUEUE) or " myapp:jobs:dedupe:" in c, c
    assert sum(c.startswith("LPUSH") for c in f.commands) == 4
    assert sorted(f.keys) == ["myapp:jobs:dedupe:add-note:k1", "myapp:jobs:dedupe:other-job:k2"]


def test_payload_that_cannot_be_encoded_writes_nothing():
    for bad in (object(), float("nan"), "\ud800"):
        f = FakeRedis()
        with pytest.raises(EnqueueError):
            make(f).enqueue("add-note", bad)
        assert f.commands == []


def test_new_enqueuer_fails_closed():
    f = FakeRedis()
    with pytest.raises(EnqueueError):
        Enqueuer(None, "a:", [])
    for p in ("", "a", "a:b:", ":", "a b:", "a:\n"):
        with pytest.raises(ConfigError):
            Enqueuer(f, p, [])
    with pytest.raises(EnqueueError):
        Enqueuer(f, "a:", ["Bad Name"])
    e = Enqueuer(f, "a:", [])
    with pytest.raises(UndeclaredJob):
        e.enqueue("x")
    assert f.commands == []


def test_new_redis_client_options():
    # new_redis reads only the four redis_* fields, so a stand-in avoids building a whole Config.
    cfg = SimpleNamespace(redis_host="redis", redis_port=6379, redis_user="u", redis_password="p")
    client = new_redis(cfg)
    try:
        pool = client.connection_pool
        kw = pool.connection_kwargs
        assert pool.max_connections == 2
        assert kw["host"] == "redis" and kw["port"] == 6379
        assert kw["socket_connect_timeout"] == 2 and kw["socket_timeout"] == 5
        assert kw["protocol"] == 2
        assert kw["lib_name"] is None and kw["lib_version"] is None
        assert kw["retry"] is None
        assert pool.timeout == 5
        # The Config fields new_redis reads must exist, so a rename is caught here.
        assert {"redis_host", "redis_port", "redis_user", "redis_password"} <= {f.name for f in fields(Config)}
    finally:
        client.close()


def test_enqueue_unique_queues_once_for_the_same_key():
    f = FakeRedis()
    e = make(f)
    job_id = e.enqueue_unique("add-note", "rem-1", 20 * HOUR, {"a": 1})
    assert job_id is not None and ULID_RE.match(job_id)
    assert f.keys[DEDUPE] == job_id and f.ttls[DEDUPE] == 20 * HOUR
    assert e.enqueue_unique("add-note", "rem-1", 20 * HOUR, {"a": 1}) is None
    assert len(f.pushed[QUEUE]) == 1
    assert e.enqueue_unique("add-note", "rem-2", HOUR) is not None
    assert e.enqueue_unique("other-job", "rem-1", HOUR) is not None
    for c in f.commands:
        assert " myapp:" in c, c


def test_enqueue_unique_full_queue_stores_no_key():
    f = FakeRedis(llen=MAX_QUEUE_LEN)
    with pytest.raises(QueueFull):
        make(f).enqueue_unique("add-note", "rem-1", HOUR)
    assert f.keys == {} and f.pushed == {}
    assert not any(c.startswith("SETNX") for c in f.commands)


def test_enqueue_unique_lpush_failure_deletes_the_key():
    f = FakeRedis(push_err=RuntimeError("OOM x"))
    with pytest.raises(RuntimeError, match="OOM"):
        make(f).enqueue_unique("add-note", "rem-1", HOUR)
    assert DEDUPE not in f.keys
    assert f.commands.count("DEL " + DEDUPE) == 1
    # A retry on a healthy Redis can enqueue again.
    f.push_err = None
    assert make(f).enqueue_unique("add-note", "rem-1", HOUR) is not None
    # A failing cleanup still surfaces the LPUSH error, not the DEL error.
    g = FakeRedis(push_err=RuntimeError("OOM y"), del_err=RuntimeError("DEL broke"))
    with pytest.raises(RuntimeError, match="OOM y"):
        make(g).enqueue_unique("add-note", "rem-1", HOUR)


def test_enqueue_unique_refuses_bad_input_before_any_redis_command():
    cases = {
        "undeclared job": ("nope", "k", HOUR, UndeclaredJob),
        "empty key": ("add-note", "", HOUR, InvalidDedupeKey),
        "space in key": ("add-note", "a b", HOUR, InvalidDedupeKey),
        "glob in key": ("add-note", "a*", HOUR, InvalidDedupeKey),
        "trailing newline": ("add-note", "a\n", HOUR, InvalidDedupeKey),
        "long key": ("add-note", "a" * 129, HOUR, InvalidDedupeKey),
        "zero ttl": ("add-note", "k", 0, InvalidDedupeKey),
        "negative ttl": ("add-note", "k", -1, InvalidDedupeKey),
        "ttl too long": ("add-note", "k", 7 * 24 * HOUR + 1, InvalidDedupeKey),
        "bool ttl": ("add-note", "k", True, InvalidDedupeKey),
        "float ttl": ("add-note", "k", 1.5, InvalidDedupeKey),
        "undeclared job wins over a bad key": ("nope", "a b", 0, UndeclaredJob),
    }
    for name, (job, key, ttl, want) in cases.items():
        f = FakeRedis()
        with pytest.raises(want):
            make(f).enqueue_unique(job, key, ttl)
        assert f.commands == [], name
    for key, ttl in [("a", 1), ("A" * 128, 7 * 24 * HOUR), ("A.b_c:d-e", HOUR)]:
        assert make(FakeRedis()).enqueue_unique("add-note", key, ttl) is not None, key


def test_enqueue_unique_oversize_and_set_error_store_nothing():
    f = FakeRedis()
    with pytest.raises(EnvelopeTooLarge):
        make(f).enqueue_unique("add-note", "k", HOUR, "a" * MAX_ENVELOPE_BYTES)
    assert f.commands == []
    g = FakeRedis(set_err=RuntimeError("NOPERM nope"))
    with pytest.raises(RuntimeError, match="NOPERM"):
        make(g).enqueue_unique("add-note", "k", HOUR)
    assert g.pushed == {}


def test_ulid_format_and_ordering():
    a = ulid.new(1_700_000_000_000)
    assert ULID_RE.match(a) is not None
    assert ulid.new(0)[:10] == "0" * 10
    assert ulid.new((1 << 48) - 1)[:10] == "7ZZZZZZZZZ"
    # 1_700_000_000_000 ms = 0x018BCFE56800 -> Crockford base32 "01HF7YAT00" (known vector).
    assert a[:10] == "01HF7YAT00"
    assert ulid.new(1_700_000_000_001)[:10] > a[:10]
    assert ulid.new(5) != ulid.new(5)
    with pytest.raises(ValueError):
        ulid.new(1 << 48)
    assert ULID_RE.match(ulid.new()) is not None
