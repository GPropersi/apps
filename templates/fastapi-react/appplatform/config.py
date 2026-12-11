"""The deploy environment (port of config.go): validated, secrets read from their *_FILE paths.

Every problem is reported, joined, naming the key and never the value. A `Config` prints with its secrets redacted.
"""

import os
import re
from collections.abc import Mapping
from dataclasses import dataclass, field

_HOST_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
_IDENT_RE = re.compile(r"^[A-Za-z0-9_-]{1,63}$")
_PREFIX_RE = re.compile(r"^[A-Za-z0-9_-]{1,63}:$")
_TEAM_RE = re.compile(r"^[a-z0-9-]+\.cloudflareaccess\.com$")
_AUD_RE = re.compile(r"^[0-9a-f]{64}$")


class ConfigError(Exception):
    """Raised by load(); `problems` are "KEY problem" strings, never values."""

    def __init__(self, problems: list[str]):
        self.problems = list(problems)
        super().__init__("config: " + "; ".join(self.problems))


@dataclass(frozen=True)
class Config:
    db_host: str
    db_port: int
    db_name: str
    db_user: str
    db_password: str = field(repr=False)
    redis_host: str
    redis_port: int
    redis_user: str
    redis_password: str = field(repr=False)
    redis_key_prefix: str
    jobs_secret: str = field(repr=False)
    access_team_domain: str
    access_aud: str

    def __repr__(self) -> str:
        return "appplatform.Config{redacted}"

    __str__ = __repr__


def load(environ: Mapping[str, str] | None = None) -> Config:
    """Read the deploy environment. Any missing or invalid value raises ConfigError naming every bad key."""
    env = os.environ if environ is None else environ
    problems: list[str] = []

    def note(key: str, problem: str) -> None:
        problems.append(f"{key} {problem}")

    def text(key: str, regex: re.Pattern[str]) -> str:
        v = env.get(key, "")
        if v == "":
            note(key, "is missing")
            return ""
        if not regex.match(v):
            note(key, "is invalid")
            return ""
        return v

    def port(key: str) -> int:
        v = env.get(key, "")
        if v == "":
            note(key, "is missing")
            return 0
        if not (v.isascii() and v.isdigit()) or not 1 <= int(v) <= 65535:
            note(key, "is invalid")
            return 0
        return int(v)

    def secret(key: str) -> str:
        path = env.get(key, "")
        if path == "":
            note(key, "is missing")
            return ""
        if not os.path.isabs(path):
            note(key, "is not an absolute path")
            return ""
        try:
            with open(path, "rb") as f:
                raw = f.read()
            value = raw.decode("utf-8")
        except (OSError, UnicodeDecodeError):
            note(key, "names a file that cannot be read")
            return ""
        value = value.removesuffix("\n")
        if value == "":
            note(key, "names an empty file")
            return ""
        return value

    cfg = Config(
        db_host=text("DB_HOST", _HOST_RE),
        db_port=port("DB_PORT"),
        db_name=text("DB_NAME", _IDENT_RE),
        db_user=text("DB_USER", _IDENT_RE),
        db_password=secret("DB_PASSWORD_FILE"),
        redis_host=text("REDIS_HOST", _HOST_RE),
        redis_port=port("REDIS_PORT"),
        redis_user=text("REDIS_USER", _IDENT_RE),
        redis_password=secret("REDIS_PASSWORD_FILE"),
        redis_key_prefix=text("REDIS_KEY_PREFIX", _PREFIX_RE),
        jobs_secret=secret("JOBS_SECRET_FILE"),
        access_team_domain=text("ACCESS_TEAM_DOMAIN", _TEAM_RE),
        access_aud=text("ACCESS_AUD", _AUD_RE),
    )
    if problems:
        raise ConfigError(problems)
    return cfg
