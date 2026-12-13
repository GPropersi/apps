"""Smoke test for the dev-only entrypoint: it builds the app with the fixed identity, serves it and always shuts down."""

import pytest

import devserver


class FakeApp:
    def __init__(self, fail: bool = False):
        self.fail = fail
        self.run_kwargs = None

    def run(self, **kwargs):
        self.run_kwargs = kwargs
        if self.fail:
            raise RuntimeError("serve failed")


def test_the_fixed_identity_is_the_lower_cased_email_for_any_token():
    ident = devserver.FixedIdentity("  Dev@Example.COM ")
    assert ident.verify("anything") == "dev@example.com"
    assert ident.verify("") == "dev@example.com"


def test_main_requires_the_dev_email(monkeypatch):
    monkeypatch.delenv("ACCESS_DEV_EMAIL", raising=False)
    monkeypatch.setattr(devserver, "assemble", lambda _boot: (_ for _ in ()).throw(AssertionError("must not assemble")))
    assert devserver.main() == 1


def test_main_assembles_with_the_fake_access_serves_on_the_dev_port_and_shuts_down(monkeypatch):
    monkeypatch.setenv("ACCESS_DEV_EMAIL", "Dev@Example.com")
    app = FakeApp()
    seen = {"shutdown": []}

    def fake_assemble(boot):
        seen["verifier"] = boot.make_verifier(None)
        return app

    monkeypatch.setattr(devserver, "assemble", fake_assemble)
    monkeypatch.setattr(devserver, "shutdown", lambda a: seen["shutdown"].append(a))
    assert devserver.main() == 0
    assert seen["verifier"].verify("token") == "dev@example.com"
    assert app.run_kwargs["host"] == "127.0.0.1" and app.run_kwargs["port"] == devserver.DEV_PORT == 8080
    assert seen["shutdown"] == [app]


def test_main_shuts_down_even_when_serving_fails(monkeypatch):
    monkeypatch.setenv("ACCESS_DEV_EMAIL", "dev@example.com")
    app = FakeApp(fail=True)
    closed = []
    monkeypatch.setattr(devserver, "assemble", lambda _boot: app)
    monkeypatch.setattr(devserver, "shutdown", lambda a: closed.append(a))
    with pytest.raises(RuntimeError, match="serve failed"):
        devserver.main()
    assert closed == [app]
