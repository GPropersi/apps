"""The explicit SQL for items, job runs and members (the queries of go-react `sql/queries.sql`).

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


@dataclass(frozen=True)
class Item:
    id: int
    text: str
    created_by: str
    source: str
    created_at: datetime


def _item(row: Any) -> Item:
    return Item(id=row[0], text=row[1], created_by=row[2], source=row[3], created_at=row[4])


class StoreTx:
    """The statements that may share one transaction (the add-note job needs the key row and the item together)."""

    def __init__(self, conn: Any):
        self._conn = conn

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
