"""The `/_jobs/<name>` endpoint the platform's job runner calls (port of jobs.go).

`JobsHandler.handle` is framework-neutral and blocking. Checks run in this order: path (404), method (405 with
`Allow: POST`), bearer (401, before any body byte is read), declared job (404), body (400), then the job func
(exception 500, success 200). Every reply is fixed `text/plain` text with nosniff and never echoes a request value, so
an unauthenticated caller cannot tell a declared job from an undeclared one. An empty secret raises at construction:
the endpoint must never run unauthenticated.
"""

import hashlib
import hmac
import json
import logging
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any

JOBS_PATH_PREFIX = "/_jobs/"
MAX_JOB_BODY = 1 << 20
MAX_LOGGED = 80
_MAX_INT64 = (1 << 63) - 1

_log = logging.getLogger("appplatform.jobs")


class NoJobsSecretError(ValueError):
    """The jobs secret is empty."""


@dataclass(frozen=True)
class JobRequest:
    """The POST body the runner sends. `idempotency_key` is what a job func dedupes on."""

    v: int
    run_id: str
    job: str
    trigger: str
    attempt: int
    scheduled_for: str | None = None
    queue_id: str | None = None
    enqueued_at: str | None = None
    payload: Any = None

    @property
    def idempotency_key(self) -> str:
        """The queue id for a queued run, else the run id (a scheduled run). Delivery is at least once."""
        return self.queue_id or self.run_id


JobFunc = Callable[[JobRequest], None]


@dataclass(frozen=True)
class Reply:
    status: int
    headers: dict[str, str] = field(default_factory=dict)
    body: bytes = b""


def clip(value: str) -> str:
    """Bound an untrusted value before it is logged (callers print it with %r, which escapes newlines)."""
    return value[:MAX_LOGGED]


def _reject_constant(_name: str) -> Any:
    raise ValueError("non-finite number")


def _is_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and abs(value) <= _MAX_INT64


def _opt_str(value: Any) -> bool:
    return value is None or isinstance(value, str)


def _parse_request(body: bytes) -> JobRequest | None:
    """Decode and type-check the body; None for anything the runner would not send."""
    try:
        data = json.loads(body.decode("utf-8"), parse_constant=_reject_constant)
    except (ValueError, RecursionError):
        return None
    if not isinstance(data, dict):
        return None
    v = data.get("v", 0)
    run_id = data.get("run_id", "")
    job = data.get("job", "")
    trigger = data.get("trigger", "")
    if trigger is None:  # Go decodes a null string as ""
        trigger = ""
    attempt = data.get("attempt", 0)
    if not (_is_int(v) and _is_int(attempt)):
        return None
    if not (isinstance(run_id, str) and isinstance(job, str) and isinstance(trigger, str)):
        return None
    optional = [data.get(key) for key in ("scheduled_for", "queue_id", "enqueued_at")]
    if not all(_opt_str(item) for item in optional):
        return None
    return JobRequest(v, run_id, job, trigger, attempt, optional[0], optional[1], optional[2], data.get("payload"))


class JobsHandler:
    def __init__(self, secret: bytes, funcs: dict[str, JobFunc | None]):
        if not secret:
            raise NoJobsSecretError("jobs secret is empty")
        self._secret_sum = hashlib.sha256(b"Bearer " + secret).digest()
        self._funcs = dict(funcs)

    def _authorized(self, authorization: str | None) -> bool:
        """Compare fixed-length digests in constant time, so neither the content nor the length of the secret shows."""
        got = hashlib.sha256((authorization or "").encode("utf-8", "surrogatepass")).digest()
        return hmac.compare_digest(got, self._secret_sum)

    def _reply(self, job: str, status: int, why: str, extra: dict[str, str] | None = None) -> Reply:
        _log.info("jobs: call job=%r status=%d why=%r", clip(job), status, why)
        # A fixed plain-text reason: the runner shows it as the error text and no request value is ever echoed.
        headers = {"Content-Type": "text/plain; charset=utf-8", "X-Content-Type-Options": "nosniff"}
        headers.update(extra or {})
        return Reply(status, headers, (why + "\n").encode("ascii"))

    def handle(
        self,
        method: str,
        path: str,
        authorization: str | None,
        read_body: Callable[[int], bytes],
    ) -> Reply:
        """Answer one call. `read_body(n)` returns up to n bytes, is called at most once and only after the bearer."""
        job = path[len(JOBS_PATH_PREFIX) :] if path.startswith(JOBS_PATH_PREFIX) else ""
        if not job or "/" in job:
            return self._reply(job, 404, "not found")
        if method != "POST":
            return self._reply(job, 405, "method not allowed", {"Allow": "POST"})
        if not self._authorized(authorization):
            return self._reply(job, 401, "unauthorized")
        if job not in self._funcs:
            return self._reply(job, 404, "job not declared")
        try:
            body = read_body(MAX_JOB_BODY + 1)
        except Exception:
            _log.warning("jobs: job=%r body read failed", clip(job), exc_info=True)
            return self._reply(job, 400, "bad request body")
        req = _parse_request(body) if len(body) <= MAX_JOB_BODY else None
        if req is None or req.v != 1 or not req.run_id or req.job != job or req.attempt < 1:
            return self._reply(job, 400, "bad request body")
        try:
            self._run(self._funcs[job], req)
        except Exception as exc:
            _log.error("jobs: job=%r run_id=%r failed: %r", clip(job), clip(req.run_id), clip(repr(exc)))
            return self._reply(job, 500, "job failed")
        return self._reply(job, 200, "ok")

    @staticmethod
    def _run(func: JobFunc | None, req: JobRequest) -> None:
        """A None func succeeds with no work (verify_jobs rejects it at startup); an exception is never a 2xx.

        Only Exception is caught: SystemExit and cancellation propagate to the adapter, never answering 2xx. The func
        gets no context, so a runner timeout cannot stop it.
        """
        if func is not None:
            func(req)
