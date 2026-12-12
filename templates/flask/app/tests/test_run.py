"""Ports the go-react run_test.go names that apply here: the startup order and what each failure leaves behind."""

import logging
import subprocess
import sys
from pathlib import Path
from zoneinfo import ZoneInfoNotFoundError

import pytest

from appplatform import config as platform_config
from appplatform.config import Config
from appplatform.declared import DeclaredApp
from app import main, run
from app.main import shutdown
from app.run import Boot, StartupError, assemble, build
from fakes import FakeDb, FakePool, FakeVerifier

APP_YAML = "name: example\nnotifs: true\nnotifs_id: a0b0c0d0e0\njobs:\n  - name: add-note\n    timeout: 30s\n"


def make_config(**over) -> Config:
    base = dict(
        db_host="db", db_port=5432, db_name="x", db_user="u", db_password="p", redis_host="r", redis_port=6379,
        redis_user="u", redis_password="p", redis_key_prefix="x:", jobs_secret="s3cret",
        access_team_domain="team.cloudflareaccess.com", access_aud="a" * 64,
    )
    base.update(over)
    return Config(**base)


class Recorder:
    """A Boot whose every step is a fake that records its name, in order."""

    def __init__(self, tmp_path: Path, app_yaml: str = APP_YAML, **fail):
        self.order: list[str] = []
        self.pool = FakePool(FakeDb())
        self.queue_closed = 0
        yaml_path = tmp_path / "app.yaml"
        yaml_path.write_text(app_yaml, encoding="utf-8")
        self.boot = Boot(
            app_yaml=yaml_path,
            migrations_dir=run.MIGRATIONS_DIR,
            static_dir=None,
            load_zone=self.step("zone", fail, lambda: object()),
            load_config=self.step("config", fail, lambda: make_config()),
            open_pool=self.step("open_pool", fail, lambda _cfg: self.pool),
            migrate=self.step("migrate", fail, lambda _pool, _dir: 3),
            make_verifier=self.step("verifier", fail, lambda _cfg: FakeVerifier()),
            make_enqueuer=self.step("enqueuer", fail, lambda _cfg, _decl: (object(), self.close_queue)),
            make_notifs=lambda _app: None,
        )

    def close_queue(self) -> None:
        self.queue_closed += 1

    def step(self, name, fail, fn):
        def run_step(*args):
            self.order.append(name)
            if name in fail:
                raise fail[name]
            return fn(*args)

        return run_step


def test_a_jobs_mismatch_stops_before_the_database(tmp_path):
    yaml = "jobs:\n  - name: add-note\n    timeout: 30s\n  - name: extra-job\n    timeout: 30s\n"
    rec = Recorder(tmp_path, yaml)
    with pytest.raises(StartupError) as err:
        assemble(rec.boot)
    assert err.value.step == "jobs"
    assert "jobs mismatch" in str(err.value) and "extra-job" in str(err.value)
    assert rec.order == ["zone", "config"]  # no pool, no migration, no listener

    other = Recorder(tmp_path, "jobs:\n  - name: other\n    timeout: 30s\n")
    with pytest.raises(StartupError, match="jobs mismatch"):  # declared with no func, and the func with no declaration
        assemble(other.boot)
    assert other.order == ["zone", "config"]


def test_a_migration_failure_stops_the_startup_and_closes_the_pool(tmp_path):
    rec = Recorder(tmp_path, migrate=RuntimeError("migration 2 failed"))
    with pytest.raises(StartupError, match="migration 2 failed") as err:
        assemble(rec.boot)
    assert err.value.step == "migrations"
    assert rec.order == ["zone", "config", "open_pool", "migrate"]  # no verifier, queue or listen
    assert rec.pool.closed == 1


@pytest.mark.parametrize(
    ("name", "step"),
    [
        ("zone", "zone"), ("config", "config"), ("open_pool", "database"), ("migrate", "migrations"),
        ("verifier", "access"), ("enqueuer", "queue"),
    ],
)
def test_each_startup_error_stops_and_names_its_step(tmp_path, name, step):
    rec = Recorder(tmp_path, **{name: RuntimeError("boom")})
    with pytest.raises(StartupError) as err:
        assemble(rec.boot)
    assert err.value.step == step
    assert str(err.value).startswith(f"startup: {step}: ")
    # Whatever was opened before the failure is closed again; the failing step itself opened nothing.
    assert rec.pool.closed == (1 if name in ("migrate", "verifier", "enqueuer") else 0)
    assert rec.queue_closed == 0


@pytest.mark.parametrize("name", ["zone", "config", "open_pool", "migrate", "verifier", "enqueuer"])
def test_build_exits_non_zero_for_each_startup_failure(tmp_path, name):
    rec = Recorder(tmp_path, **{name: RuntimeError("boom")})
    with pytest.raises(SystemExit) as exit_info:
        build(rec.boot)
    assert exit_info.value.code == 1


def test_a_failure_after_the_queue_closes_the_queue_client_too(tmp_path):
    rec = Recorder(tmp_path)

    def broken(_app):
        raise RuntimeError("notifs boom")

    rec.boot.make_notifs = broken
    with pytest.raises(StartupError) as err:
        assemble(rec.boot)
    assert err.value.step == "notifs"
    assert rec.pool.closed == 1 and rec.queue_closed == 1


def test_an_empty_jobs_secret_is_a_startup_error(tmp_path):
    rec = Recorder(tmp_path)
    rec.boot.load_config = lambda: make_config(jobs_secret="")
    with pytest.raises(StartupError) as err:
        assemble(rec.boot)
    assert err.value.step == "jobs handler"
    assert rec.pool.closed == 0 and rec.order == ["zone"]


@pytest.mark.parametrize("yaml", [": : :", "jobs: nope\n"])
def test_a_bad_app_yaml_is_a_startup_error(tmp_path, yaml):
    with pytest.raises(StartupError) as err:
        assemble(Recorder(tmp_path, yaml).boot)
    assert err.value.step == "jobs"


def test_a_zone_that_failed_to_load_is_the_named_zone_step(tmp_path, monkeypatch):
    rec = Recorder(tmp_path)
    rec.boot.load_zone = run._load_zone
    assert run._load_zone() is run.SCHEDULE_ZONE
    monkeypatch.setattr(run, "_ZONE_ERROR", ZoneInfoNotFoundError("America/Los_Angeles"))
    with pytest.raises(StartupError) as err:
        assemble(rec.boot)
    assert err.value.step == "zone" and "ZoneInfoNotFoundError" in str(err.value)
    assert rec.order == []  # the zone step failed first; nothing else ran


@pytest.mark.parametrize("first", ["app.main", "app.run"])
def test_the_modules_import_in_either_order(first):
    root = Path(__file__).resolve().parent.parent.parent
    code = f"import {first}, app.main, app.run; assert app.main.run is app.run; assert 'wsgi' not in vars(app.main)"
    done = subprocess.run(
        [sys.executable, "-B", "-c", code], cwd=root, env={"PYTHONPATH": str(root), "PATH": ""},
        capture_output=True, text=True, timeout=60,
    )
    assert done.returncode == 0, done.stderr[-500:]


def test_a_missing_app_yaml_is_a_startup_error(tmp_path):
    rec = Recorder(tmp_path)
    rec.boot.app_yaml = tmp_path / "missing.yaml"
    with pytest.raises(StartupError):
        assemble(rec.boot)


def test_a_queue_that_is_not_wired_is_a_startup_error(tmp_path):
    rec = Recorder(tmp_path)
    rec.boot.make_enqueuer = lambda _cfg, _decl: (None, None)
    with pytest.raises(StartupError, match="queue is not wired"):
        assemble(rec.boot)
    assert rec.pool.closed == 1


def test_a_missing_access_aud_is_named(tmp_path):
    rec = Recorder(tmp_path)
    rec.boot.load_config = lambda: platform_config.load({})
    with pytest.raises(StartupError) as err:
        assemble(rec.boot)
    assert "ACCESS_AUD" in str(err.value)


def test_the_steps_run_in_the_documented_order_and_shutdown_closes_everything(tmp_path):
    rec = Recorder(tmp_path)
    app = assemble(rec.boot)
    assert rec.order == ["zone", "config", "open_pool", "migrate", "verifier", "enqueuer"]
    assert app.extensions["jobs"].store is not None  # wired after the migrations, before the listener
    assert rec.pool.closed == 0 and rec.queue_closed == 0  # open while serving
    assert app.test_client().get("/healthz").status_code == 200
    shutdown(app)
    assert rec.pool.closed == 1 and rec.queue_closed == 1
    shutdown(app)  # the closers ran once; a second call does nothing
    assert rec.pool.closed == 1 and rec.queue_closed == 1


def test_a_failing_closer_is_logged_and_does_not_stop_the_rest(tmp_path, caplog):
    rec = Recorder(tmp_path)
    app = assemble(rec.boot)

    def broken() -> None:
        raise RuntimeError("secret-detail")

    app.extensions["closers"].append(broken)
    shutdown(app)
    assert rec.pool.closed == 1 and rec.queue_closed == 1
    assert "shutdown close failed class=RuntimeError" in caplog.text and "secret-detail" not in caplog.text


def test_the_display_name_reaches_the_page(tmp_path):
    rec = Recorder(tmp_path, APP_YAML + "display_name: Family Pantry\n")
    rec.boot.static_dir = None
    app = assemble(rec.boot)
    assert app.extensions["deps"].display_name == "Family Pantry"


def test_wsgi_is_built_on_first_read_and_cached(monkeypatch):
    sentinel = object()
    calls = []
    monkeypatch.setattr(run, "build", lambda: calls.append(1) or sentinel)
    try:
        assert main.wsgi is sentinel and main.wsgi is sentinel
        assert calls == [1]
        with pytest.raises(AttributeError):
            main.nothing_else  # noqa: B018
    finally:
        vars(main).pop("wsgi", None)


def test_a_failed_startup_reaches_gunicorn_as_an_exception_not_a_system_exit(monkeypatch):
    def failing():
        raise SystemExit(1)

    monkeypatch.setattr(run, "build", failing)
    try:
        with pytest.raises(RuntimeError, match="startup failed"):
            main.wsgi  # noqa: B018
        assert "wsgi" not in vars(main)
    finally:
        vars(main).pop("wsgi", None)


def test_the_static_dir_is_relative_to_the_package():
    assert run.STATIC_DIR == Path(run.__file__).resolve().parent / "static"
    assert (run.STATIC_DIR / "app.css").is_file()


def test_the_startup_log_carries_the_app_name_and_steps(tmp_path, caplog):
    with caplog.at_level(logging.INFO, logger="app.run"):
        assemble(Recorder(tmp_path).boot)
    assert "server ready app=example" in caplog.text
    for step in ("zone", "config", "jobs", "database", "migrations", "access", "queue"):
        assert f"startup step={step} ok duration_ms=" in caplog.text


def test_build_exits_non_zero_naming_the_step(tmp_path, caplog):
    rec = Recorder(tmp_path, config=RuntimeError("config boom"))
    with caplog.at_level(logging.INFO), pytest.raises(SystemExit) as exit_info:
        build(rec.boot)
    assert exit_info.value.code == 1
    assert "startup: config: " in caplog.text


def test_production_notifs_is_off_unless_declared_and_fails_closed(caplog):
    off = DeclaredApp(name="example", notifs=False, notifs_id="a0b0c0d0e0")
    assert run.production_notifs(off) is None
    with caplog.at_level(logging.INFO, logger="app.run"):
        assert run.production_notifs(DeclaredApp(name="example", notifs=True, notifs_id="")) is None
    assert "notifs disabled step=notifs_app_id" in caplog.text
    on = run.production_notifs(DeclaredApp(name="example", notifs=True, notifs_id="a0b0c0d0e0"))
    assert on is not None
    on.close()


def test_the_migrations_are_plain_sql_without_goose_annotations():
    files = sorted(p.name for p in run.MIGRATIONS_DIR.iterdir())
    assert files == ["00001_init.sql", "00002_phone_notifications.sql", "00003_members.sql"]
    for name in files:
        text = (run.MIGRATIONS_DIR / name).read_text(encoding="utf-8")
        assert "goose" not in text.lower() and "DROP TABLE" not in text, name
    assert "text_pattern_ops" in (run.MIGRATIONS_DIR / "00003_members.sql").read_text(encoding="utf-8")
