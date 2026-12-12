"""Smoke test for the dev-only entrypoint: it builds the app with the fixed identity and serves it on the dev port."""

import devserver


def test_the_fixed_identity_is_the_lower_cased_email_for_any_token():
    ident = devserver.FixedIdentity("  Dev@Example.COM ")
    assert ident.verify("anything") == "dev@example.com"
    assert ident.verify("") == "dev@example.com"


def test_main_requires_the_dev_email(monkeypatch):
    monkeypatch.delenv("ACCESS_DEV_EMAIL", raising=False)
    monkeypatch.setattr(devserver, "assemble", lambda _boot: (_ for _ in ()).throw(AssertionError("must not assemble")))
    assert devserver.main() == 1


def test_main_assembles_with_the_fake_access_and_serves_on_the_dev_port(monkeypatch):
    monkeypatch.setenv("ACCESS_DEV_EMAIL", "Dev@Example.com")
    sentinel = object()
    seen = {}

    def fake_assemble(boot):
        seen["verifier"] = boot.make_verifier(None)
        return sentinel

    def fake_run(app, **kwargs):
        seen["app"] = app
        seen["kwargs"] = kwargs

    monkeypatch.setattr(devserver, "assemble", fake_assemble)
    monkeypatch.setattr(devserver.uvicorn, "run", fake_run)
    assert devserver.main() == 0
    assert seen["verifier"].verify("token") == "dev@example.com"
    assert seen["app"] is sentinel
    assert seen["kwargs"]["host"] == "127.0.0.1" and seen["kwargs"]["port"] == devserver.DEV_PORT == 8080
