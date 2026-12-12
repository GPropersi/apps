"""The startup sequence (go-react `run.go`): every step before the listener, in order, and any failure exits non-zero.

Order: schedule zone, config, declared jobs + `verify_jobs`, jobs handler (an empty secret is an error), Postgres pool,
migrations, Access verifier, Redis client and enqueuer. Only then does gunicorn listen (step 9 of the contract). A
failure raises `StartupError` naming the step; `build()` logs it and exits 1 so the deploy health check fails and the old
container is restored. Nothing before the listener touches the database until the jobs check has passed.
"""

import atexit
import logging
import sys
import time
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import yaml
from flask import Flask

from appplatform import config as platform_config
from appplatform import db as platform_db
from appplatform.access import AccessVerifier
from appplatform.config import Config
from appplatform.declared import DeclaredApp, declared_app, declared_jobs, verify_jobs
from appplatform.enqueue import Enqueuer, new_redis
from appplatform.jobs import JobsHandler
from appplatform.notifs import NOTIFS_SECRETS_DIR, NotifsClient, notifs_app_id
from app.jobs import Jobs
from app.main import Deps, create_app, shutdown
from app.store import Store

log = logging.getLogger("app.run")

try:
    from appplatform.zone import SCHEDULE_ZONE

    _ZONE_ERROR: Exception | None = None
except Exception as _exc:  # tzdata missing: reported by the `zone` startup step, not as an import crash
    SCHEDULE_ZONE = None
    _ZONE_ERROR = _exc

APP_ROOT = Path(__file__).resolve().parent.parent
APP_YAML = APP_ROOT / "app.yaml"
MIGRATIONS_DIR = Path(__file__).resolve().parent / "migrations"
STATIC_DIR = Path(__file__).resolve().parent / "static"  # the committed assets, relative to the package
LISTEN_PORT = 8080  # gunicorn binds it (the Dockerfile ENTRYPOINT)
DEFAULT_DISPLAY_NAME = "App"


class StartupError(Exception):
    """A startup step failed. `step` names it; the message never carries a secret value."""

    def __init__(self, step: str, detail: str):
        self.step = step
        super().__init__(f"startup: {step}: {detail}")


def _load_zone() -> Any:
    """The schedule zone, or the error that importing appplatform.zone raised (it loads the zone at import by design,
    so the import is guarded above and the failure surfaces here as the named `zone` startup step)."""
    if _ZONE_ERROR is not None:
        raise _ZONE_ERROR
    return SCHEDULE_ZONE


def display_name(app_yaml: Path) -> str:
    """The app's `display_name` from app.yaml (`name` when it is empty, a generic label when app.yaml cannot be read;
    startup has already reported that through the jobs step). Go: `Server.displayName`."""
    try:
        doc = yaml.safe_load(app_yaml.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, yaml.YAMLError):
        return DEFAULT_DISPLAY_NAME
    if not isinstance(doc, dict):
        return DEFAULT_DISPLAY_NAME
    for key in ("display_name", "name"):
        value = doc.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    return DEFAULT_DISPLAY_NAME


def _make_verifier(cfg: Config) -> AccessVerifier:
    return AccessVerifier(cfg.access_team_domain, cfg.access_aud)


def _make_enqueuer(cfg: Config, declared: list[str]) -> tuple[Enqueuer, Callable[[], None] | None]:
    redis_client = new_redis(cfg)
    try:
        return Enqueuer(redis_client, cfg.redis_key_prefix, declared), redis_client.close
    except Exception:
        redis_client.close()
        raise


def production_notifs(app: DeclaredApp) -> NotifsClient | None:
    """The notifs client when app.yaml opts in. Every failure fails closed: it is logged (step and class only) and
    leaves the client None, so the app still starts and notify calls answer notify_unavailable. The client reads its
    secret files lazily, so absent secrets are not a startup error."""
    if not app.notifs:
        return None
    try:
        app_id = notifs_app_id(app.notifs_id)
    except ValueError:
        log.error("notifs disabled step=notifs_app_id reason=%r", "app.yaml has no valid notifs_id")
        return None
    return NotifsClient(NOTIFS_SECRETS_DIR, app_id, app_name=app.name)


@dataclass
class Boot:
    """The pieces startup wires together. Production uses the defaults; tests and the dev server replace parts."""

    app_yaml: Path = APP_YAML
    migrations_dir: Path = MIGRATIONS_DIR
    static_dir: Path | None = STATIC_DIR
    load_zone: Callable[[], Any] = _load_zone
    load_config: Callable[[], Config] = platform_config.load
    open_pool: Callable[[Config], Any] = platform_db.open_pool
    migrate: Callable[[Any, Path], int] = platform_db.migrate
    make_verifier: Callable[[Config], Any] = _make_verifier
    make_enqueuer: Callable[[Config, list[str]], tuple[Any, Callable[[], None] | None]] = _make_enqueuer
    make_notifs: Callable[[DeclaredApp], Any] = production_notifs


def _step(name: str, fn: Callable[[], Any]) -> Any:
    started = time.monotonic()
    try:
        result = fn()
    except StartupError:
        raise
    except Exception as exc:
        log.error("startup step=%s failed class=%s duration_ms=%d", name, type(exc).__name__, int((time.monotonic() - started) * 1000))
        raise StartupError(name, f"{type(exc).__name__}: {exc}") from exc
    log.info("startup step=%s ok duration_ms=%d", name, int((time.monotonic() - started) * 1000))
    return result


def assemble(boot: Boot) -> Flask:
    """Run the startup steps and return the app. On a failure everything opened so far is closed and StartupError is
    raised."""
    started = time.monotonic()
    closers: list[Callable[[], None]] = []
    try:
        _step("zone", boot.load_zone)
        cfg = _step("config", boot.load_config)
        declared = _step("jobs", lambda: declared_jobs(str(boot.app_yaml)))
        jobs = Jobs()
        funcs = jobs.funcs()
        _step("jobs", lambda: verify_jobs(declared, funcs))
        handler = _step("jobs handler", lambda: JobsHandler(cfg.jobs_secret.encode("utf-8"), funcs))

        pool = _step("database", lambda: boot.open_pool(cfg))
        closers.append(pool.close)
        applied = _step("migrations", lambda: boot.migrate(pool, boot.migrations_dir))
        jobs.store = Store(pool)

        verifier = _step("access", lambda: boot.make_verifier(cfg))
        enqueuer, close_enqueuer = _step("queue", lambda: boot.make_enqueuer(cfg, declared))
        if enqueuer is None:
            raise StartupError("queue", "queue is not wired")
        if close_enqueuer is not None:
            closers.append(close_enqueuer)

        app_decl = declared_app(str(boot.app_yaml))
        notifs = _step("notifs", lambda: boot.make_notifs(app_decl))
        if notifs is not None and hasattr(notifs, "close"):
            closers.append(notifs.close)

        deps = Deps(
            verifier=verifier, jobs=handler, pool=pool, enqueuer=enqueuer, notifs=notifs, declared_app=app_decl,
            static_dir=boot.static_dir, display_name=display_name(boot.app_yaml),
        )
        app = _step("app", lambda: create_app(deps, closers=closers))
    except BaseException:
        _close_all(closers)
        raise

    app.extensions["jobs"] = jobs
    log.info(
        "server ready app=%s notifs=%s migrations_applied=%s startup_ms=%d",
        app_decl.name or "-", app_decl.notifs, applied, int((time.monotonic() - started) * 1000),
    )
    return app


def _close_all(closers: list[Callable[[], None]]) -> None:
    for close in reversed(closers):
        try:
            close()
        except Exception as exc:
            log.error("startup cleanup close failed class=%s", type(exc).__name__)


def build(boot: Boot | None = None) -> Flask:
    """Production entry (`app.main.wsgi`): configure logging, run the startup order, exit 1 on any failure. The pool and
    the queue client are closed when the worker exits (gunicorn's graceful stop ends in a normal interpreter exit)."""
    logging.basicConfig(
        level=logging.INFO, stream=sys.stderr, format="%(asctime)s %(levelname)s %(name)s %(message)s",
    )
    try:
        app = assemble(boot or Boot())
        atexit.register(shutdown, app)
        return app
    except StartupError as exc:
        log.error("%s", exc)
        raise SystemExit(1) from exc
    except Exception as exc:
        log.error("startup: unexpected failure class=%s", type(exc).__name__, exc_info=True)
        raise SystemExit(1) from exc
