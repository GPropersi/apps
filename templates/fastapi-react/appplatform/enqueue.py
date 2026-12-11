"""Put jobs on the app's queue in the envelope the platform job runner expects (port of enqueue.go).

Limits come from platform/jobs/CONTRACT.md section 1: the serialized envelope is at most 65536 UTF-8 bytes and the
queue holds at most 1000 items. `Enqueuer.enqueue` checks, in order: the job is declared (before any Redis command),
the payload encodes, the envelope fits, `LLEN` is under the cap, then `LPUSH`. Each refusal writes nothing. The `LLEN`
check and the `LPUSH` are two commands, so the cap is a soft bound under concurrent enqueues. Redis errors (OOM,
NOPERM, connection) propagate unchanged.
"""

import json
import logging
import re
from collections.abc import Callable, Iterable
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Any, Protocol

import redis

from appplatform import ulid
from appplatform.config import _PREFIX_RE, Config, ConfigError

MAX_ENVELOPE_BYTES = 65536
MAX_QUEUE_LEN = 1000
MIN_DEDUPE_TTL_SECONDS = 1
MAX_DEDUPE_TTL_SECONDS = 7 * 24 * 3600

_JOB_NAME_RE = re.compile(r"[a-z][a-z0-9_-]{0,62}")
_DEDUPE_KEY_RE = re.compile(r"[A-Za-z0-9._:-]{1,128}")

_EPOCH = datetime(1970, 1, 1, tzinfo=timezone.utc)

_log = logging.getLogger("appplatform.enqueue")


class EnqueueError(Exception):
    """Base of every error the enqueuer raises itself (Redis errors are not wrapped)."""


class UndeclaredJob(EnqueueError):
    """The job is not in the app's app.yaml `jobs[]`. Raised before any Redis command."""


class EnvelopeTooLarge(EnqueueError):
    """The serialized envelope is over 65536 bytes; nothing was written."""


class QueueFull(EnqueueError):
    """The queue already holds 1000 items; nothing was written."""


class InvalidDedupeKey(EnqueueError):
    """The `enqueue_unique` key or ttl is outside the allowed range. Raised before any Redis command."""


class RedisClient(Protocol):
    """The part of `redis.Redis` the Enqueuer uses, so tests can record and fail commands."""

    def llen(self, name: str) -> int: ...
    def lpush(self, name: str, *values: bytes) -> int: ...
    def set(self, name: str, value: str, *, nx: bool, ex: int) -> bool | None: ...
    def delete(self, *names: str) -> int: ...


def new_redis(cfg: Config) -> redis.Redis:
    """The app's Redis client: a tiny pool (the shared Redis serves many apps), timeouts on every call, and no retries
    (a retried LPUSH could enqueue a job twice). No CLIENT SETINFO round trip; mirrors the runner."""
    pool = redis.BlockingConnectionPool(  # blocks for a free connection like go-redis, never errors on a busy pool
        timeout=5,
        host=cfg.redis_host,
        port=cfg.redis_port,
        username=cfg.redis_user,
        password=cfg.redis_password,
        max_connections=2,
        protocol=2,
        retry=None,
        socket_connect_timeout=2,
        socket_timeout=5,
        lib_name=None,
        lib_version=None,
    )
    return redis.Redis(connection_pool=pool)


@dataclass(frozen=True)
class _Prepared:
    id: str
    body: bytes


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


def _dumps(value: Any) -> str:
    """Compact JSON like Go's encoder with HTML escaping off: `<`, `>`, `&` and non-ASCII stay literal, so the size limit
    measures the same envelope the runner sees (floats render as Python does, and dict keys keep insertion order, so only
    strings and ints are byte-identical to Go). U+2028/2029 are escaped as Go does. NaN and Infinity are refused."""
    text = json.dumps(value, separators=(",", ":"), ensure_ascii=False, allow_nan=False)
    return text.replace("\u2028", "\\u2028").replace("\u2029", "\\u2029")


class Enqueuer:
    """Adds jobs to the app's queue (`<prefix>jobs:queue`)."""

    def __init__(
        self,
        rdb: RedisClient,
        key_prefix: str,
        declared: Iterable[str],
        *,
        now: Callable[[], datetime] | None = None,
    ):
        if rdb is None:
            raise EnqueueError("enqueuer needs a redis client")
        if not isinstance(key_prefix, str) or not _PREFIX_RE.fullmatch(key_prefix):
            raise ConfigError(["REDIS_KEY_PREFIX is invalid"])
        names = set()
        for name in declared:
            if not isinstance(name, str) or not _JOB_NAME_RE.fullmatch(name):
                raise EnqueueError("enqueuer given an invalid job name")
            names.add(name)
        self._rdb = rdb
        self._prefix = key_prefix
        self._queue_key = key_prefix + "jobs:queue"
        self._declared = frozenset(names)
        self._now = now or _utc_now

    def _prepare(self, job: str, payload: Any) -> _Prepared:
        if job not in self._declared:
            raise UndeclaredJob("job is not declared in app.yaml")
        now = self._now()
        if now.tzinfo is None:
            raise EnqueueError("enqueue clock must return an aware datetime")
        now = now.astimezone(timezone.utc)
        job_id = ulid.new((now - _EPOCH) // timedelta(milliseconds=1))
        try:
            body = _dumps(
                {
                    "v": 1,
                    "id": job_id,
                    "job": job,
                    "payload": payload,
                    "enqueued_at": now.strftime("%Y-%m-%dT%H:%M:%SZ"),
                }
            ).encode("utf-8")
        except (TypeError, ValueError, RecursionError) as err:
            raise EnqueueError(f"enqueue {job!r}: payload: {err}") from err
        if len(body) > MAX_ENVELOPE_BYTES:
            raise EnvelopeTooLarge("job envelope is over 65536 bytes")
        return _Prepared(job_id, body)

    def _check_room(self) -> None:
        if self._rdb.llen(self._queue_key) >= MAX_QUEUE_LEN:
            raise QueueFull("job queue is full")

    def enqueue(self, job: str, payload: Any = None) -> str:
        """Queue `job` with `payload` (any JSON-encodable value) and return the new job id (a ULID)."""
        prepared = self._prepare(job, payload)
        self._check_room()
        self._rdb.lpush(self._queue_key, prepared.body)
        return prepared.id

    def enqueue_unique(self, job: str, key: str, ttl_seconds: int, payload: Any = None) -> str | None:
        """`enqueue` that queues at most one job per (job, key) within `ttl_seconds` (1 s to 7 days).

        Order: declared job, key and ttl, payload and size, the queue cap (QueueFull stores no key), then
        `SET <prefix>jobs:dedupe:<job>:<key> <id> NX EX <ttl>`. Returns None, queuing nothing, when the key already
        exists. If the LPUSH then fails the key is deleted (best effort; a leftover key expires after the ttl) so a
        retry can enqueue. An ambiguous LPUSH error can double-enqueue; the consumer's own idempotency absorbs that.
        """
        if job not in self._declared:
            raise UndeclaredJob("job is not declared in app.yaml")
        if (
            not isinstance(key, str)
            or not _DEDUPE_KEY_RE.fullmatch(key)
            or isinstance(ttl_seconds, bool)
            or not isinstance(ttl_seconds, int)
            or not MIN_DEDUPE_TTL_SECONDS <= ttl_seconds <= MAX_DEDUPE_TTL_SECONDS
        ):
            raise InvalidDedupeKey("invalid dedupe key or ttl")
        prepared = self._prepare(job, payload)
        self._check_room()
        dedupe_key = f"{self._prefix}jobs:dedupe:{job}:{key}"
        if not self._rdb.set(dedupe_key, prepared.id, nx=True, ex=ttl_seconds):
            return None
        try:
            self._rdb.lpush(self._queue_key, prepared.body)
        except BaseException:
            try:
                self._rdb.delete(dedupe_key)
            except Exception as err:
                _log.warning("dedupe key cleanup failed job=%r error=%s", job, type(err).__name__)
            raise
        return prepared.id
