"""Small Postgres pool and a plain ordered migration runner (port of the go-react postgres.go behaviour).

PgBouncer-safe: unnamed statements only (`prepare_threshold=None`), no session state, no advisory locks. The role has
`CONNECTION LIMIT 3`, so the pool holds at most 2 connections and migrations share it. Go runs goose with no locking
and a 60s total timeout; this runner does the same with `NNNNN_*.sql` files recorded in `schema_migrations` (a database
migrated by the Go template's goose table is not recognised: apps start fresh).
"""

import logging
import re
import threading
import time
from contextlib import ExitStack
from pathlib import Path
from typing import Any

from psycopg.conninfo import make_conninfo
from psycopg_pool import ConnectionPool

from appplatform.config import Config

log = logging.getLogger("appplatform.db")

MAX_CONNECTIONS = 2
CONNECT_TIMEOUT_S = 5
CHECKOUT_TIMEOUT_S = 5
MIGRATE_TIMEOUT_S = 60

_FILE_RE = re.compile(r"^(\d{5})_[A-Za-z0-9_.-]+\.sql$")

_CREATE_TABLE = (
    "CREATE TABLE IF NOT EXISTS schema_migrations ("
    "version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())"
)


class MigrationError(Exception):
    """A migration failed (rolled back), the directory is invalid, or the run timed out."""


def open_pool(cfg: Config) -> ConnectionPool:
    """Open the pool from the DB_* settings and check the database answers. Errors never carry the password."""
    conninfo = make_conninfo(
        host=cfg.db_host,
        port=cfg.db_port,
        dbname=cfg.db_name,
        user=cfg.db_user,
        password=cfg.db_password,
        sslmode="disable",  # the database is on the private platform network
        connect_timeout=CONNECT_TIMEOUT_S,
    )
    pool = ConnectionPool(
        conninfo,
        min_size=0,
        max_size=MAX_CONNECTIONS,
        timeout=CHECKOUT_TIMEOUT_S,
        kwargs={"prepare_threshold": None},
        open=False,
    )
    started = time.monotonic()
    log.info("db pool opening host=%s port=%s db=%s max_size=%d", cfg.db_host, cfg.db_port, cfg.db_name, MAX_CONNECTIONS)
    pool.open()
    try:
        with pool.connection() as conn:
            conn.execute("SELECT 1")
    except Exception as exc:
        log.error("db pool check failed (%s) duration_ms=%d", type(exc).__name__, _ms(started))
        pool.close()
        raise
    log.info("db pool ready duration_ms=%d", _ms(started))
    return pool


def _ms(started: float) -> int:
    return int((time.monotonic() - started) * 1000)


def _migration_files(migrations_dir: Path) -> list[tuple[str, Path]]:
    files: list[tuple[str, Path]] = []
    try:
        entries = sorted(migrations_dir.iterdir())
    except OSError as exc:
        raise MigrationError(f"cannot read the migrations directory: {type(exc).__name__}") from exc
    for path in entries:
        if not path.is_file() or path.suffix != ".sql":
            continue
        m = _FILE_RE.match(path.name)
        if m is None:
            raise MigrationError(f"migration file {path.name!r} is not named NNNNN_name.sql")
        files.append((m.group(1), path))
    versions = [v for v, _ in files]
    if len(set(versions)) != len(versions):
        raise MigrationError("two migration files share a version")
    return files


def migrate(pool: Any, migrations_dir: str | Path, timeout_s: float = MIGRATE_TIMEOUT_S) -> int:
    """Apply the pending migrations in version order, each file in its own transaction, and return how many ran.

    Applied versions are skipped, so a second run against the same state applies nothing. A failing file rolls back
    and raises MigrationError naming its version. The whole run is bounded by `timeout_s`: the deadline is checked
    before each file and a timer cancels the statement in flight.
    """
    started = time.monotonic()
    deadline = started + timeout_s
    files = _migration_files(Path(migrations_dir))
    applied = 0
    timed_out = threading.Event()
    finished = threading.Event()

    def remaining() -> float:
        left = deadline - time.monotonic()
        if left <= 0:
            timed_out.set()
            raise MigrationError(f"migrations exceeded {timeout_s}s")
        return left

    log.info("migrations start files=%d timeout_s=%s", len(files), timeout_s)
    with ExitStack() as stack:
        try:
            conn = stack.enter_context(pool.connection(timeout=remaining()))
        except MigrationError:
            raise
        except Exception as exc:
            log.error("migration pool checkout failed (%s): %s", type(exc).__name__, exc)
            raise MigrationError(f"migration pool checkout failed: {type(exc).__name__}") from exc

        def on_timeout() -> None:
            if not finished.is_set():
                timed_out.set()
                conn.cancel()

        timer = threading.Timer(remaining(), on_timeout)
        timer.daemon = True
        timer.start()
        try:
            # Every statement runs inside a transaction() block: a bare execute would open an implicit transaction
            # and turn the next block into a savepoint that never commits.
            try:
                with conn.transaction():
                    conn.execute(_CREATE_TABLE)
                with conn.transaction():
                    done = {row[0] for row in conn.execute("SELECT version FROM schema_migrations").fetchall()}
            except Exception as exc:
                if timed_out.is_set():
                    raise MigrationError(f"migrations cancelled: exceeded {timeout_s}s") from exc
                log.error("migration bookkeeping failed (%s): %s", type(exc).__name__, exc)
                raise MigrationError(f"migration bookkeeping failed: {type(exc).__name__}: {exc}") from exc
            for version, path in files:
                if version in done:
                    continue
                remaining()
                sql = path.read_text(encoding="utf-8")
                step = time.monotonic()
                try:
                    with conn.transaction():
                        conn.execute(sql)
                        conn.execute("INSERT INTO schema_migrations (version) VALUES (%s)", (version,))
                except Exception as exc:
                    if timed_out.is_set():
                        raise MigrationError(f"migration {version} cancelled: exceeded {timeout_s}s") from exc
                    log.error("migration %s failed (%s): %s", version, type(exc).__name__, exc)
                    raise MigrationError(f"migration {version} failed: {type(exc).__name__}: {exc}") from exc
                applied += 1
                log.info("migration %s applied duration_ms=%d", version, _ms(step))
        finally:
            finished.set()
            timer.cancel()
    log.info("migrations done applied=%d duration_ms=%d", applied, _ms(started))
    return applied
