"""The explicit SQL for items, job runs, members and phone notifications (the queries of go-react `sql/queries.sql`).

Every statement runs inside `conn.transaction()` opened before the first statement, so a block is a real transaction and
never a savepoint inside an implicit one. The pool checkout is bounded (5s): a saturated pool raises
`psycopg_pool.PoolTimeout`, which callers treat as a store failure. Statements use the unnamed protocol only
(PgBouncer-safe; the pool sets `prepare_threshold=None`).
"""

from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime
from typing import Any

LIST_ITEMS_LIMIT = 50

_LIST_ITEMS = "SELECT id, text, created_by, source, created_at FROM items ORDER BY id DESC LIMIT 50"
_CREATE_ITEM = (
    "INSERT INTO items (text, created_by, source) VALUES (%s, %s, %s) "
    "RETURNING id, text, created_by, source, created_at"
)
_INSERT_JOB_RUN = "INSERT INTO job_runs (idempotency_key, job) VALUES (%s, %s) ON CONFLICT DO NOTHING"
_RECORD_MEMBER = "INSERT INTO members (email) VALUES (%s) ON CONFLICT (email) DO NOTHING"
# Prefix search as a range (the ~>=~ / ~<~ operators use the text_pattern_ops index under any collation; there is no
# LIKE, so no escaping). COLLATE "C" keeps that index in the plan and gives byte order.
_SEARCH_MEMBERS = (
    "SELECT email FROM members WHERE email ~>=~ %s::text AND email ~<~ %s::text AND email <> %s::text "
    'ORDER BY email COLLATE "C" LIMIT %s'
)
# Phone notifications, per person keyed by the lower-cased email. The per-person advisory lock is taken first in every
# read-then-write of a person's notify rows, so two concurrent first calls provision once and the destination cap holds.
_LOCK_NOTIFS_EMAIL = "SELECT pg_advisory_xact_lock(hashtext(%s::text))"
_GET_NTFY_USER_ID = "SELECT ntfy_user_id FROM notifs_users WHERE email = %s"
_SET_NTFY_USER_ID = "INSERT INTO notifs_users (email, ntfy_user_id) VALUES (%s, %s) ON CONFLICT DO NOTHING"
_LIST_DESTINATIONS = "SELECT id, notifs_id, kind, label, hint, stale FROM destinations WHERE email = %s ORDER BY id"
_COUNT_DESTINATIONS = "SELECT count(*)::bigint FROM destinations WHERE email = %s"
_GET_DESTINATION_COUNTS = (
    "SELECT count(*)::bigint AS total, (count(*) FILTER (WHERE stale))::bigint AS stale "
    "FROM destinations WHERE email = %s"
)
_INSERT_DESTINATION = (
    "INSERT INTO destinations (email, notifs_id, kind, label, hint) VALUES (%s, %s, %s, %s, %s) "
    "RETURNING id, notifs_id, kind, label, hint, stale"
)
_GET_OWN_DESTINATION = (
    "SELECT id, notifs_id, kind, label, hint, stale FROM destinations WHERE id = %s AND email = %s"
)
_SET_OWN_DESTINATION_STALE = "UPDATE destinations SET stale = %s WHERE id = %s AND email = %s"
_DELETE_OWN_DESTINATION = "DELETE FROM destinations WHERE id = %s AND email = %s"


@dataclass(frozen=True)
class Item:
    id: int
    text: str
    created_by: str
    source: str
    created_at: datetime


@dataclass(frozen=True)
class Destination:
    """One stored phone destination. `notifs_id` is the id delivery-api owns; the URL and secrets are never stored."""

    id: int
    notifs_id: int
    kind: str
    label: str
    hint: str
    stale: bool


def _item(row: Any) -> Item:
    return Item(id=row[0], text=row[1], created_by=row[2], source=row[3], created_at=row[4])


def _destination(row: Any) -> Destination:
    return Destination(id=row[0], notifs_id=row[1], kind=row[2], label=row[3], hint=row[4], stale=row[5])


class StoreTx:
    """The statements that may share one transaction (the add-note job needs the key row and the item together; the
    notify flows need the advisory lock with their reads and writes)."""

    def __init__(self, conn: Any):
        self._conn = conn

    def lock_notifs_email(self, email: str) -> None:
        """Block until no other transaction holds this person's notify lock; it is released at commit or rollback."""
        self._conn.execute(_LOCK_NOTIFS_EMAIL, (email,))

    def get_ntfy_user_id(self, email: str) -> str | None:
        row = self._conn.execute(_GET_NTFY_USER_ID, (email,)).fetchone()
        return None if row is None else row[0]

    def set_ntfy_user_id(self, email: str, ntfy_user_id: str) -> None:
        self._conn.execute(_SET_NTFY_USER_ID, (email, ntfy_user_id))

    def count_destinations(self, email: str) -> int:
        row = self._conn.execute(_COUNT_DESTINATIONS, (email,)).fetchone()
        return int(row[0]) if row is not None else 0

    def insert_destination(self, email: str, notifs_id: int, kind: str, label: str, hint: str) -> Destination:
        row = self._conn.execute(_INSERT_DESTINATION, (email, notifs_id, kind, label, hint)).fetchone()
        if row is None:
            raise RuntimeError("store: insert returned no row")
        return _destination(row)

    def insert_job_run(self, idempotency_key: str, job: str) -> int:
        """Rows inserted: 0 when the key already exists (a redelivery)."""
        return int(self._conn.execute(_INSERT_JOB_RUN, (idempotency_key, job)).rowcount)

    def create_item(self, text: str, created_by: str, source: str) -> Item:
        row = self._conn.execute(_CREATE_ITEM, (text, created_by, source)).fetchone()
        if row is None:
            raise RuntimeError("store: insert returned no row")
        return _item(row)


class Store:
    def __init__(self, pool: Any):
        self._pool = pool

    @contextmanager
    def transaction(self) -> Iterator[StoreTx]:
        """One pooled connection and one transaction: commit when the block ends, roll back when it raises."""
        with self._pool.connection() as conn, conn.transaction():
            yield StoreTx(conn)

    def list_items(self) -> list[Item]:
        with self._pool.connection() as conn, conn.transaction():
            return [_item(row) for row in conn.execute(_LIST_ITEMS).fetchall()]

    def create_item(self, text: str, created_by: str, source: str) -> Item:
        with self.transaction() as tx:
            return tx.create_item(text, created_by, source)

    def record_member(self, email: str) -> None:
        with self._pool.connection() as conn, conn.transaction():
            conn.execute(_RECORD_MEMBER, (email,))

    def search_members(self, prefix: str, upper: str, viewer_email: str, max_rows: int) -> list[str]:
        with self._pool.connection() as conn, conn.transaction():
            rows = conn.execute(_SEARCH_MEMBERS, (prefix, upper, viewer_email, max_rows)).fetchall()
        return [row[0] for row in rows]

    def phone_state(self, email: str) -> dict[str, Any]:
        """What the web shows: whether ntfy is set up and how many destinations exist (two reads, as in go-react)."""
        ntfy = self.get_ntfy_user_id(email) is not None
        total, stale = self.destination_counts(email)
        return {"ntfy": ntfy, "destinations": total, "stale_destinations": stale}

    def get_ntfy_user_id(self, email: str) -> str | None:
        """The person's ntfy user id, or None when they have no notifs_users row (not set up)."""
        with self._pool.connection() as conn, conn.transaction():
            row = conn.execute(_GET_NTFY_USER_ID, (email,)).fetchone()
        return None if row is None else row[0]

    def destination_counts(self, email: str) -> tuple[int, int]:
        """(total, stale) destinations of one person."""
        with self._pool.connection() as conn, conn.transaction():
            row = conn.execute(_GET_DESTINATION_COUNTS, (email,)).fetchone()
        return (int(row[0]), int(row[1])) if row is not None else (0, 0)

    def list_destinations(self, email: str) -> list[Destination]:
        with self._pool.connection() as conn, conn.transaction():
            return [_destination(row) for row in conn.execute(_LIST_DESTINATIONS, (email,)).fetchall()]

    def get_own_destination(self, destination_id: int, email: str) -> Destination | None:
        """The row scoped to its owner: another person's id is None, exactly like a missing one."""
        with self._pool.connection() as conn, conn.transaction():
            row = conn.execute(_GET_OWN_DESTINATION, (destination_id, email)).fetchone()
        return None if row is None else _destination(row)

    def set_own_destination_stale(self, stale: bool, destination_id: int, email: str) -> int:
        """Rows updated: 0 when the row is gone or not the person's."""
        with self._pool.connection() as conn, conn.transaction():
            return int(conn.execute(_SET_OWN_DESTINATION_STALE, (stale, destination_id, email)).rowcount)

    def delete_own_destination(self, destination_id: int, email: str) -> int:
        """Rows deleted: 0 when the row is gone or not the person's."""
        with self._pool.connection() as conn, conn.transaction():
            return int(conn.execute(_DELETE_OWN_DESTINATION, (destination_id, email)).rowcount)
