"""Test doubles shared by the app tests: an in-memory pool whose connections interpret the store's SQL by prefix, a
verifier, a queue and a delivery-api client. Every write registers an undo step, so a transaction block that raises puts
back exactly what it changed (the commit/rollback contract) without touching what a concurrent request wrote."""

import threading
import time
from contextlib import contextmanager
from datetime import datetime, timezone
from typing import Any

from appplatform.access import AccessRejected, Reason
from appplatform.notifs import DestinationState, PasswordReset, Provisioned, Result

EMAIL = "viewer@example.com"
GOOD_TOKEN = "good-token"
LOCK_WAIT_S = 10.0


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


class FakeNotifs:
    """A notifier that records its calls (go-react `fakeNotifs`). Like delivery-api, `provision` returns a password only
    the first time it provisions an email. `send_errs` is consumed one entry per send (None is a success); once empty,
    send succeeds. `provision_gate` makes the first provision signal `provision_entered` and wait for the gate."""

    def __init__(self):
        self.mu = threading.Lock()
        self.provisioned: dict[str, str] = {}
        self.provision_calls = 0
        self.provision_err: Exception | None = None
        self.provision_gate: threading.Event | None = None
        self.provision_entered: threading.Event | None = None
        self.reset_calls = 0
        self.reset_res = PasswordReset(user_id="", password="reset-pw")
        self.reset_err: Exception | None = None
        self.sends: list[Any] = []
        self.send_errs: list[Exception | None] = []
        self.ensure_calls = 0
        self.ensure_err: Exception | None = None
        self.lookups: set[int] = set()  # ids the lookup reports deliverable
        self.gone: set[int] = set()  # ids the lookup reports gone (wins over lookups)
        self.lookup_err: Exception | None = None
        self.created_id = 100
        self.create_err: Exception | None = None
        self.create_in: list[Any] = []
        self.deleted: list[int] = []
        self.delete_err: Exception | None = None
        self.on_lookup: Any = None  # runs at the start of every lookup: a hook to change state mid-flight

    def provision(self, email: str) -> Provisioned:
        with self.mu:
            self.provision_calls += 1
            err, gate, entered = self.provision_err, self.provision_gate, self.provision_entered
            self.provision_gate = self.provision_entered = None  # the gate holds the first call only
        if entered is not None:
            entered.set()
        if gate is not None:
            gate.wait(LOCK_WAIT_S)
        if err is not None:
            raise err
        with self.mu:
            if email in self.provisioned:
                return Provisioned(user_id=self.provisioned[email], person_hash="")  # already provisioned: no password
            user_id = f"u-{len(self.provisioned) + 1}"
            self.provisioned[email] = user_id
            return Provisioned(user_id=user_id, person_hash="", password="first-pw")

    def reset_password(self, email: str) -> PasswordReset:
        with self.mu:
            self.reset_calls += 1
            if self.reset_err is not None:
                raise self.reset_err
            return self.reset_res

    def create_personal_destination(self, email: str, dest: Any) -> int:
        with self.mu:
            self.create_in.append(dest)
            if self.create_err is not None:
                raise self.create_err
            self.created_id += 1
            return self.created_id

    def delete_personal_destination(self, email: str, dest_id: int) -> None:
        with self.mu:
            self.deleted.append(dest_id)
            if self.delete_err is not None:
                raise self.delete_err

    def lookup_personal_destinations(self, email: str, ids: list[int]) -> dict[int, DestinationState]:
        hook = self.on_lookup
        if hook is not None:
            hook()
        with self.mu:
            if self.lookup_err is not None:
                raise self.lookup_err
            out: dict[int, DestinationState] = {}
            for i in ids:
                if i in self.gone:
                    out[i] = DestinationState.GONE
                elif i in self.lookups:
                    out[i] = DestinationState.DELIVERABLE
                else:
                    out[i] = DestinationState.UNDELIVERABLE
            return out

    def send(self, m: Any) -> Result:
        with self.mu:
            self.sends.append(m)
            if not self.send_errs:
                return Result(status=202)
            err = self.send_errs.pop(0)
        if err is not None:
            raise err
        return Result(status=202)

    def ensure_publisher(self) -> None:
        with self.mu:
            self.ensure_calls += 1
            if self.ensure_err is not None:
                raise self.ensure_err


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
        # Phone notifications: notifs_users, destinations (a dict per row, owner in "email"), the advisory locks.
        self.ntfy_users: dict[str, str] = {}
        self.dests: list[dict[str, Any]] = []
        self.next_dest_id = 1  # a bigserial does not roll back, so neither does this
        self.fail_get_ntfy: Exception | None = None
        self.fail_counts: Exception | None = None
        self.fail_list_dests: Exception | None = None  # the phone-state read (the list of one person's destinations)
        self.fail_set_ntfy: Exception | None = None
        self.fail_insert_dest: Exception | None = None
        self.fail_delete_dest: Exception | None = None
        self.locks: dict[str, threading.Lock] = {}
        self.locks_mu = threading.Lock()

    def lock_for(self, email: str) -> threading.Lock:
        with self.locks_mu:
            return self.locks.setdefault(email, threading.Lock())

    def add_dest(self, email: str, notifs_id: int, kind: str = "discord", label: str = "d", hint: str = "abc") -> int:
        """Seed a destination row directly (no remote call); returns its id."""
        row = {"id": self.next_dest_id, "email": email, "notifs_id": notifs_id, "kind": kind, "label": label,
               "hint": hint, "stale": False}
        self.next_dest_id += 1
        self.dests.append(row)
        return row["id"]

    def dest(self, dest_id: int) -> dict[str, Any] | None:
        return next((d for d in self.dests if d["id"] == dest_id), None)


def _dest_row(d: dict[str, Any]) -> tuple:
    return (d["id"], d["notifs_id"], d["kind"], d["label"], d["hint"], d["stale"])


class FakeConn:
    def __init__(self, db: FakeDb):
        self._db = db
        self.in_tx = False
        self._undo: list[Any] = []
        self._held: list[threading.Lock] = []

    @contextmanager
    def transaction(self):
        self.in_tx = True
        self._undo, self._held = [], []
        try:
            yield self
            self._db.commits += 1
        except BaseException:
            for undo in reversed(self._undo):
                undo()
            raise
        finally:
            for lock in self._held:
                lock.release()
            self.in_tx = False

    def execute(self, sql: str, params=()):
        assert self.in_tx, "statement run outside conn.transaction(): the store must open the block first"
        db = self._db
        if sql.startswith("INSERT INTO members"):
            if db.member_delay_s:
                time.sleep(db.member_delay_s)
            if db.fail_members is not None:
                raise db.fail_members
            if params[0] not in db.members:
                db.members.add(params[0])
                self._undo.append(lambda email=params[0]: db.members.discard(email))
            return Cursor()
        if sql.startswith("INSERT INTO job_runs"):
            key, job = params
            if key in db.job_runs:
                return Cursor(rowcount=0)
            db.job_runs[key] = job
            self._undo.append(lambda: db.job_runs.pop(key, None))
            return Cursor(rowcount=1)
        if sql.startswith("INSERT INTO items"):
            if db.fail_items is not None:
                raise db.fail_items
            text, created_by, source = params
            row = (db.next_id, text, created_by, source, datetime(2026, 1, 2, 3, 4, 5, tzinfo=timezone.utc))
            before = db.next_id
            db.next_id += 1
            db.items.append(row)

            def undo_item(row=row, before=before):
                db.items.remove(row)
                db.next_id = before

            self._undo.append(undo_item)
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
        return self._notify(sql, params)

    def _notify(self, sql: str, params) -> Cursor:
        db = self._db
        if sql.startswith("SELECT pg_advisory_xact_lock"):
            lock = db.lock_for(params[0])
            if lock in self._held:  # re-entrant within one transaction, like pg_advisory_xact_lock
                return Cursor()
            if not lock.acquire(timeout=LOCK_WAIT_S):
                raise TimeoutError("fake advisory lock wait")
            self._held.append(lock)  # held until the transaction ends
            return Cursor()
        if sql.startswith("SELECT ntfy_user_id"):
            if db.fail_get_ntfy is not None:
                raise db.fail_get_ntfy
            user_id = db.ntfy_users.get(params[0])
            return Cursor([(user_id,)] if user_id is not None else [])
        if sql.startswith("INSERT INTO notifs_users"):
            if db.fail_set_ntfy is not None:
                raise db.fail_set_ntfy
            email, user_id = params
            if email not in db.ntfy_users:  # ON CONFLICT DO NOTHING
                db.ntfy_users[email] = user_id
                self._undo.append(lambda: db.ntfy_users.pop(email, None))
            return Cursor()
        if sql.startswith("SELECT id, notifs_id") and "ORDER BY id" in sql:
            if db.fail_list_dests is not None:
                raise db.fail_list_dests
            return Cursor([_dest_row(d) for d in sorted(db.dests, key=lambda d: d["id"]) if d["email"] == params[0]])
        if sql.startswith("SELECT id, notifs_id"):
            dest_id, email = params
            return Cursor([_dest_row(d) for d in db.dests if d["id"] == dest_id and d["email"] == email])
        if sql.startswith("SELECT count(*)::bigint AS total"):
            if db.fail_counts is not None:
                raise db.fail_counts
            mine = [d for d in db.dests if d["email"] == params[0]]
            return Cursor([(len(mine), sum(1 for d in mine if d["stale"]))])
        if sql.startswith("SELECT count(*)::bigint"):
            return Cursor([(sum(1 for d in db.dests if d["email"] == params[0]),)])
        if sql.startswith("INSERT INTO destinations"):
            if db.fail_insert_dest is not None:
                raise db.fail_insert_dest
            email, notifs_id, kind, label, hint = params
            dest_id = db.add_dest(email, notifs_id, kind, label, hint)
            row = db.dest(dest_id)
            self._undo.append(lambda: db.dests.remove(row))
            return Cursor([_dest_row(row)], rowcount=1)
        if sql.startswith("UPDATE destinations"):
            stale, dest_id, email = params
            row = next((d for d in db.dests if d["id"] == dest_id and d["email"] == email), None)
            if row is None:
                return Cursor(rowcount=0)
            before = row["stale"]
            row["stale"] = stale
            self._undo.append(lambda: row.__setitem__("stale", before))
            return Cursor(rowcount=1)
        if sql.startswith("DELETE FROM destinations"):
            if db.fail_delete_dest is not None:
                raise db.fail_delete_dest
            dest_id, email = params
            row = next((d for d in db.dests if d["id"] == dest_id and d["email"] == email), None)
            if row is None:
                return Cursor(rowcount=0)
            db.dests.remove(row)
            self._undo.append(lambda: db.dests.append(row))
            return Cursor(rowcount=1)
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
