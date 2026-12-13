import pytest

from appplatform import config

# Distinctive values, so a leak into an error or a repr is unmistakable.
SECRET_DB = "db-pass-SENTINEL-1"
SECRET_REDIS = "redis-pass-SENTINEL-2"
SECRET_JOBS = "jobs-secret-SENTINEL-3"
TEAM = "acme.cloudflareaccess.com"
AUD = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"

KEYS = [
    "DB_HOST",
    "DB_PORT",
    "DB_NAME",
    "DB_USER",
    "DB_PASSWORD_FILE",
    "REDIS_HOST",
    "REDIS_PORT",
    "REDIS_USER",
    "REDIS_PASSWORD_FILE",
    "REDIS_KEY_PREFIX",
    "JOBS_SECRET_FILE",
    "ACCESS_TEAM_DOMAIN",
    "ACCESS_AUD",
]


@pytest.fixture
def env(tmp_path):
    def write(name, content):
        p = tmp_path / name
        p.write_text(content, encoding="utf-8")
        return str(p)

    return {
        "DB_HOST": "pg.internal",
        "DB_PORT": "5432",
        "DB_NAME": "my_app",
        "DB_USER": "my_app",
        "DB_PASSWORD_FILE": write("db-password", SECRET_DB + "\n"),
        "REDIS_HOST": "redis.internal",
        "REDIS_PORT": "6379",
        "REDIS_USER": "my-app",
        "REDIS_PASSWORD_FILE": write("redis-password", SECRET_REDIS + "\n"),
        "REDIS_KEY_PREFIX": "my-app:",
        "JOBS_SECRET_FILE": write("jobs-secret", SECRET_JOBS),
        "ACCESS_TEAM_DOMAIN": TEAM,
        "ACCESS_AUD": AUD,
    }


def test_load_valid(env):
    c = config.load(env)
    assert c.db_host == "pg.internal"
    assert c.db_port == 5432
    assert c.db_name == "my_app"
    assert c.redis_port == 6379
    assert c.redis_key_prefix == "my-app:"
    # Exactly one trailing newline is stripped.
    assert c.db_password == SECRET_DB
    assert c.redis_password == SECRET_REDIS
    assert c.jobs_secret == SECRET_JOBS


def test_load_strips_only_one_newline(env):
    with open(env["DB_PASSWORD_FILE"], "w", encoding="utf-8") as f:
        f.write("pw\n\n")
    assert config.load(env).db_password == "pw\n"


@pytest.mark.parametrize("key", KEYS)
def test_load_missing_key_is_named(env, key):
    del env[key]
    with pytest.raises(config.ConfigError) as e:
        config.load(env)
    assert any(p.startswith(key + " ") for p in e.value.problems)
    assert key in str(e.value)


@pytest.mark.parametrize(
    "key,val",
    [
        ("DB_HOST", "bad host/leak-SENTINEL"),
        ("DB_PORT", "99999-leak-SENTINEL"),
        ("DB_NAME", "has space leak-SENTINEL"),
        ("REDIS_PORT", "0"),
        ("REDIS_KEY_PREFIX", "no-colon-leak-SENTINEL"),
        ("ACCESS_TEAM_DOMAIN", "evil.example.com-leak-SENTINEL"),
        ("ACCESS_AUD", "not-hex-leak-SENTINEL"),
        ("JOBS_SECRET_FILE", "relative/leak-SENTINEL"),
    ],
)
def test_load_invalid_values_name_the_key_never_the_value(env, key, val):
    env[key] = val
    with pytest.raises(config.ConfigError) as e:
        config.load(env)
    assert key in str(e.value)
    assert "leak-SENTINEL" not in str(e.value)
    assert "leak-SENTINEL" not in repr(e.value.problems)


def test_unreadable_and_empty_secret_files(env, tmp_path):
    env["DB_PASSWORD_FILE"] = str(tmp_path / "absent")
    with pytest.raises(config.ConfigError) as e:
        config.load(env)
    assert "DB_PASSWORD_FILE" in str(e.value)


def test_empty_secret_file(env):
    with open(env["JOBS_SECRET_FILE"], "w", encoding="utf-8") as f:
        f.write("\n")
    with pytest.raises(config.ConfigError) as e:
        config.load(env)
    assert "JOBS_SECRET_FILE" in str(e.value)


def test_every_problem_is_reported():
    with pytest.raises(config.ConfigError) as e:
        config.load({})
    for key in KEYS:
        assert key in str(e.value)
    assert len(e.value.problems) == len(KEYS)


def test_config_never_prints_values(env):
    c = config.load(env)
    printed = "|".join([repr(c), str(c), f"{c}", f"{c!r}"])
    for v in [SECRET_DB, SECRET_REDIS, SECRET_JOBS, "pg.internal", AUD]:
        assert v not in printed

    env["DB_HOST"] = "pg.internal bad"
    del env["ACCESS_AUD"]
    with pytest.raises(config.ConfigError) as e:
        config.load(env)
    text = str(e.value) + repr(e.value) + repr(e.value.args)
    for v in [SECRET_DB, SECRET_REDIS, SECRET_JOBS, "pg.internal", AUD, env["DB_PASSWORD_FILE"]]:
        assert v not in text


def test_load_reads_the_process_environment(env, monkeypatch):
    for k, v in env.items():
        monkeypatch.setenv(k, v)
    assert config.load().db_host == "pg.internal"
    monkeypatch.setenv("DB_HOST", "")
    with pytest.raises(config.ConfigError):
        config.load()
