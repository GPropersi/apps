"""Test doubles shared by the app tests: an in-memory pool whose connections interpret the store's SQL by prefix, and a
verifier. A transaction block snapshots the state and restores it when the block raises (the commit/rollback contract)."""

import copy
import time
from contextlib import contextmanager
from datetime import datetime, timezone
from typing import Any

from appplatform.access import AccessRejected, Reason

EMAIL = "viewer@example.com"
GOOD_TOKEN = "good-token"


class FakeVerifier:
    """Accepts GOOD_TOKEN only; anything else is rejected like an invalid JWT."""

    def verify(self, token: str) -> str:
        if token == GOOD_TOKEN:
            return EMAIL
        raise AccessRejected(Reason.INVALID)


class FakeEnqueuer:
    """Records enqueue calls; `error` makes the next calls raise it."""

    def __init__(self):
        self.calls: list[tuple[str, Any]] = []
        self.error: Exception | None = None

    def enqueue(self, job: str, payload: Any = None) -> str:
        if self.error is not None:
            raise self.error
        self.calls.append((job, payload))
        return "01TESTULID0000000000000000"


class Cursor:
    def __init__(self, rows=None, rowcount=0):
        self._rows = rows or []
        self.rowcount = rowcount

    def fetchone(self):
        return self._rows[0] if self._rows else None

    def fetchall(self):
        return list(self._rows)


class FakeDb:
    """State plus the failure switches the tests flip."""

    def __init__(self):
        self.commits = 0
        self.items: list[tuple] = []
        self.job_runs: dict[str, str] = {}
        self.members: set[str] = set()
        self.next_id = 1
        self.fail_items: Exception | None = None
        self.fail_members: Exception | None = None
        self.checkout_error: Exception | None = None
        self.member_delay_s = 0.0
        self.checkouts = 0
        self.fail_list: Exception | None = None
        self.fail_search: Exception | None = None
        self.searches = 0

    def snapshot(self):
        return copy.deepcopy((self.items, self.job_runs, self.members, self.next_id))

    def restore(self, state) -> None:
        self.items, self.job_runs, self.members, self.next_id = state


class FakeConn:
    def __init__(self, db: FakeDb):
        self._db = db
        self.in_tx = False

    @contextmanager
    def transaction(self):
        state = self._db.snapshot()
        self.in_tx = True
        try:
            yield self
            self._db.commits += 1
        except BaseException:
            self._db.restore(state)
            raise
        finally:
            self.in_tx = False

    def execute(self, sql: str, params=()):
        assert self.in_tx, "statement run outside conn.transaction(): the store must open the block first"
        db = self._db
        if sql.startswith("INSERT INTO members"):
            if db.member_delay_s:
                time.sleep(db.member_delay_s)
            if db.fail_members is not None:
                raise db.fail_members
            db.members.add(params[0])
            return Cursor()
        if sql.startswith("INSERT INTO job_runs"):
            key, job = params
            if key in db.job_runs:
                return Cursor(rowcount=0)
            db.job_runs[key] = job
            return Cursor(rowcount=1)
        if sql.startswith("INSERT INTO items"):
            if db.fail_items is not None:
                raise db.fail_items
            text, created_by, source = params
            row = (db.next_id, text, created_by, source, datetime(2026, 1, 2, 3, 4, 5, tzinfo=timezone.utc))
            db.next_id += 1
            db.items.append(row)
            return Cursor([row], rowcount=1)
        if sql.startswith("SELECT id, text"):
            if db.fail_list is not None:
                raise db.fail_list
            return Cursor(sorted(db.items, key=lambda r: -r[0])[:50])
        if sql.startswith("SELECT email FROM members"):
            # The range query: prefix <= email < upper, byte order (COLLATE "C"), the viewer excluded, capped.
            db.searches += 1
            if db.fail_search is not None:
                raise db.fail_search
            low, high, viewer, cap = params
            rows = sorted((m for m in db.members if low <= m < high and m != viewer), key=lambda m: m.encode())
            return Cursor([(m,) for m in rows[:cap]])
        raise AssertionError("the fake pool does not know this SQL: " + sql[:40])


class FakePool:
    def __init__(self, db: FakeDb | None = None):
        self.db = db or FakeDb()
        self.closed = 0

    @contextmanager
    def connection(self):
        self.db.checkouts += 1
        if self.db.checkout_error is not None:
            raise self.db.checkout_error
        yield FakeConn(self.db)

    def close(self) -> None:
        self.closed += 1
