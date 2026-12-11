"""Migration runner and pool construction against a fake connection (real Postgres is exercised in Step 13)."""

import re
import time
from contextlib import contextmanager
from pathlib import Path
from typing import Any

import pytest

from appplatform import db
from appplatform.config import Config
from appplatform.db import MigrationError, migrate, open_pool

FORBIDDEN_SQL = re.compile(r"\bSET\b|\bLISTEN\b|\bPREPARE\b|pg_advisory_lock\(", re.IGNORECASE)


class FakeCursor:
    def __init__(self, rows: list[tuple[str]]):
        self._rows = rows

    def fetchall(self) -> list[tuple[str]]:
        return self._rows


class FakeConn:
    """Records SQL and transaction boundaries; `state` plays the recorded schema_migrations rows."""

    def __init__(self, applied: list[str] | None = None, fail_on: str | None = None, block_s: float = 0):
        self.log: list[str] = []
        self.versions: list[str] = list(applied or [])
        self.fail_on = fail_on
        self.block_s = block_s
        self.cancelled = False
        self._staged: list[str] = []

    @contextmanager
    def transaction(self) -> Any:
        self.log.append("BEGIN")
        self._staged = []
        try:
            yield
        except BaseException:
            self.log.append("ROLLBACK")
            self._staged = []
            raise
        self.versions.extend(self._staged)
        self.log.append("COMMIT")

    def execute(self, sql: str, params: tuple[str, ...] | None = None) -> FakeCursor:
        self.log.append(sql)
        if self.block_s:
            time.sleep(self.block_s)
        if self.cancelled:
            raise RuntimeError("canceling statement due to user request")
        if params and sql.startswith("INSERT INTO schema_migrations"):
            self._staged.append(params[0])
        if self.fail_on is not None and self.fail_on in sql:
            raise RuntimeError("boom")
        if sql.startswith("SELECT version"):
            return FakeCursor([(v,) for v in self.versions])
        return FakeCursor([])

    def cancel(self) -> None:
        self.cancelled = True

    def applied_files(self) -> list[str]:
        return [s for s in self.log if s.startswith("-- file ")]


class FakePool:
    def __init__(self, conn: FakeConn):
        self.conn = conn
        self.timeouts: list[float] = []

    @contextmanager
    def connection(self, timeout: float | None = None) -> Any:
        self.timeouts.append(timeout if timeout is not None else -1)
        yield self.conn


def write_migrations(tmp_path: Path, names: dict[str, str]) -> Path:
    for name, body in names.items():
        (tmp_path / name).write_text(body, encoding="utf-8")
    return tmp_path


def three(tmp_path: Path) -> Path:
    return write_migrations(
        tmp_path,
        {
            "00003_c.sql": "-- file 3",
            "00001_a.sql": "-- file 1",
            "00002_b.sql": "-- file 2",
            "README.md": "ignored",
        },
    )


def test_applies_in_version_order(tmp_path: Path) -> None:
    conn = FakeConn()
    assert migrate(FakePool(conn), three(tmp_path)) == 3
    assert conn.applied_files() == ["-- file 1", "-- file 2", "-- file 3"]
    assert conn.versions == ["00001", "00002", "00003"]


def test_already_applied_versions_are_skipped(tmp_path: Path) -> None:
    conn = FakeConn(applied=["00001", "00002"])
    assert migrate(FakePool(conn), three(tmp_path)) == 1
    assert conn.applied_files() == ["-- file 3"]


def test_second_run_applies_nothing(tmp_path: Path) -> None:
    conn = FakeConn()
    d = three(tmp_path)
    assert migrate(FakePool(conn), d) == 3
    conn.log.clear()
    assert migrate(FakePool(conn), d) == 0
    assert conn.applied_files() == []


def test_each_file_runs_in_its_own_transaction(tmp_path: Path) -> None:
    conn = FakeConn()
    migrate(FakePool(conn), three(tmp_path))
    log = conn.log
    for n in (1, 2, 3):
        i = log.index(f"-- file {n}")
        assert log[i - 1] == "BEGIN"
        assert log[i + 1].startswith("INSERT INTO schema_migrations")
        assert log[i + 2] == "COMMIT"
    assert log.count("BEGIN") == log.count("COMMIT") == 5  # create table, read versions, 3 files


def test_failing_file_rolls_back_and_raises_naming_the_version(tmp_path: Path) -> None:
    conn = FakeConn(fail_on="-- file 2")
    with pytest.raises(MigrationError, match="00002"):
        migrate(FakePool(conn), three(tmp_path))
    assert conn.versions == ["00001"]
    assert conn.log[-1] == "ROLLBACK"
    assert "-- file 3" not in conn.log


def test_failing_version_insert_rolls_back_the_file_body(tmp_path: Path) -> None:
    conn = FakeConn(fail_on="INSERT INTO schema_migrations")
    with pytest.raises(MigrationError, match="00001"):
        migrate(FakePool(conn), three(tmp_path))
    assert conn.versions == []
    assert conn.log[-1] == "ROLLBACK"


def test_missing_directory_raises_migration_error(tmp_path: Path) -> None:
    with pytest.raises(MigrationError, match="migrations directory"):
        migrate(FakePool(FakeConn()), tmp_path / "nope")


def test_pool_checkout_failure_is_wrapped_and_logged(tmp_path: Path, caplog: pytest.LogCaptureFixture) -> None:
    class BrokenPool:
        def connection(self, timeout: float | None = None) -> Any:
            raise TimeoutError("pool timeout")

    with caplog.at_level("ERROR", logger="appplatform.db"), pytest.raises(MigrationError, match="checkout"):
        migrate(BrokenPool(), three(tmp_path))
    assert "checkout failed" in caplog.text


def test_no_session_state_or_locks_in_emitted_sql(tmp_path: Path) -> None:
    conn = FakeConn()
    migrate(FakePool(conn), three(tmp_path))
    emitted = [s for s in conn.log if s not in ("BEGIN", "COMMIT", "ROLLBACK") and not s.startswith("--")]
    assert emitted
    for sql in emitted:
        assert FORBIDDEN_SQL.search(sql) is None, sql


def test_bad_directory_contents_fail_closed(tmp_path: Path) -> None:
    conn = FakeConn()
    with pytest.raises(MigrationError):
        migrate(FakePool(conn), write_migrations(tmp_path, {"1_bad.sql": "x"}))
    assert conn.log == []


def test_duplicate_versions_are_refused(tmp_path: Path) -> None:
    d = write_migrations(tmp_path, {"00001_a.sql": "a", "00001_b.sql": "b"})
    with pytest.raises(MigrationError, match="share a version"):
        migrate(FakePool(FakeConn()), d)


def test_timeout_bounds_the_run(tmp_path: Path) -> None:
    conn = FakeConn(block_s=0.5)
    started = time.monotonic()
    with pytest.raises(MigrationError, match="exceeded|cancelled"):
        migrate(FakePool(conn), three(tmp_path), timeout_s=0.2)
    assert time.monotonic() - started < 2
    assert conn.cancelled


def test_timeout_is_handed_to_the_pool_checkout(tmp_path: Path) -> None:
    pool = FakePool(FakeConn())
    migrate(pool, three(tmp_path), timeout_s=30)
    assert 0 < pool.timeouts[0] <= 30


class RecordingPool:
    instances: list["RecordingPool"] = []

    def __init__(self, conninfo: str, **kw: Any):
        self.conninfo = conninfo
        self.kw = kw
        self.opened = False
        self.closed = False
        self.conn = FakeConn()
        RecordingPool.instances.append(self)

    def open(self) -> None:
        self.opened = True

    def close(self) -> None:
        self.closed = True

    @contextmanager
    def connection(self) -> Any:
        yield self.conn


def config() -> Config:
    return Config(
        db_host="db",
        db_port=5432,
        db_name="appdb",
        db_user="appuser",
        db_password="s3cr3t pass",
        redis_host="r",
        redis_port=6379,
        redis_user="u",
        redis_password="p",
        redis_key_prefix="a:",
        jobs_secret="j",
        access_team_domain="t.cloudflareaccess.com",
        access_aud="0" * 64,
    )


def test_pool_is_built_with_max_size_2_checkout_5_and_no_prepared_statements(monkeypatch: pytest.MonkeyPatch) -> None:
    RecordingPool.instances.clear()
    monkeypatch.setattr(db, "ConnectionPool", RecordingPool)
    pool = open_pool(config())
    assert pool is RecordingPool.instances[0]
    kw = RecordingPool.instances[0].kw
    assert kw["max_size"] == 2
    assert kw["min_size"] == 0
    assert kw["timeout"] == 5
    assert kw["kwargs"] == {"prepare_threshold": None}
    assert RecordingPool.instances[0].opened
    info = RecordingPool.instances[0].conninfo
    assert "connect_timeout=5" in info and "sslmode=disable" in info and "host=db" in info
    assert "SELECT 1" in RecordingPool.instances[0].conn.log


def test_pool_is_closed_when_the_database_does_not_answer(monkeypatch: pytest.MonkeyPatch) -> None:
    class Dead(RecordingPool):
        @contextmanager
        def connection(self) -> Any:
            raise OSError("unreachable")
            yield  # unreachable; makes this a generator for @contextmanager

    Dead.instances.clear()
    monkeypatch.setattr(db, "ConnectionPool", Dead)
    with pytest.raises(OSError):
        open_pool(config())
    assert Dead.instances[0].closed
