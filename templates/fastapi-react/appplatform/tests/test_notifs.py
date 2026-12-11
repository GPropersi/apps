"""Ports every test in notifs_test.go to notifs.py, with an `httpx.MockTransport` standing in for delivery-api.

Keys, addresses and secrets here are made up; nothing is a real credential.
"""

import json
import logging
from pathlib import Path

import httpx
import pytest

from appplatform import notifs
from appplatform.notifs import (
    DestinationState,
    LookedUpDestination,
    Message,
    NotifsClient,
    NotifsError,
    NotifsRetryable,
    NotifsServerError,
    NotifsUnconfigured,
    PersonalDestinationInput,
    deliverable,
    notifs_app_id,
)

KEY = "dak_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
CLIENT_ID = "id-client.access"
CLIENT_SECRET = "s3cr3t-client-value"
EMAIL = "person@example.test"
BASE_URL = "https://notifs-delivery.example.test"
FIXTURE = Path(__file__).resolve().parent.parent / "testdata" / "notifs-app-ids.txt"


class Hub:
    """Records every request and answers with the current status and body."""

    def __init__(self):
        self.requests: list[httpx.Request] = []
        self.status = 200
        self.body = "{}"
        self.location = ""
        self.raises: Exception | None = None

    def set(self, status: int, body: str) -> None:
        self.status, self.body = status, body

    def __call__(self, request: httpx.Request) -> httpx.Response:
        request.read()
        self.requests.append(request)
        if self.raises is not None:
            raise self.raises
        headers = {"Location": self.location} if self.location else {}
        return httpx.Response(self.status, content=self.body.encode(), headers=headers)


def write_files(d: Path, files: dict[str, str]) -> None:
    for name, v in files.items():
        (d / name).write_text(v)


def full_files() -> dict[str, str]:
    return {
        "notifs-key": KEY + "\n",
        "notifs-access-client-id": CLIENT_ID + "\n",
        "notifs-access-client-secret": CLIENT_SECRET + "\n",
        "notifs-base-url": BASE_URL + "\n",
    }


def make_client(d: Path, hub: Hub, app_id: str = "apps_birthdays", **kw) -> NotifsClient:
    return NotifsClient(str(d), app_id, transport=httpx.MockTransport(hub), **kw)


@pytest.fixture
def hub() -> Hub:
    return Hub()


@pytest.fixture
def secrets(tmp_path: Path) -> Path:
    write_files(tmp_path, full_files())
    return tmp_path


@pytest.fixture
def client(secrets: Path, hub: Hub) -> NotifsClient:
    return make_client(secrets, hub)


def basic_message(**kw) -> Message:
    return Message(channel="all", idempotency_key="k", recipient=EMAIL, **kw)


def test_send_headers_body_and_result(client, hub):
    hub.set(202, '{"message":{"message_id":"m1"},"duplicate":true}')
    res = client.send(
        Message(
            channel="all",
            idempotency_key="rem-1",
            recipient=EMAIL,
            via="both",
            personal_destination_ids=[3, 4],
            title="T",
            body="B",
        )
    )
    assert (res.status, res.message_id, res.duplicate) == (202, "m1", True)
    assert len(hub.requests) == 1
    req = hub.requests[0]
    assert req.method == "POST" and req.url.path == "/v1/messages"
    h = req.headers
    assert h["CF-Access-Client-Id"] == CLIENT_ID
    assert h["CF-Access-Client-Secret"] == CLIENT_SECRET
    assert h["Authorization"] == "Bearer " + KEY
    assert h["Content-Type"] == "application/json"
    body = json.loads(req.content)
    assert body["app_id"] == "apps_birthdays" and body["channel"] == "all" and body["idempotency_key"] == "rem-1"
    assert body["to"] == {"recipient": EMAIL, "via": "both", "personal_destination_ids": [3, 4]}
    assert body["display"] == {"title": "T", "body": "B"}
    assert body["payload"] == {}


def test_send_omits_via_and_ids_when_unset(client, hub):
    client.send(basic_message())
    assert json.loads(hub.requests[0].content)["to"] == {"recipient": EMAIL}


def test_log_lines_carry_app_and_notifs_app_id(secrets, hub, tmp_path_factory, caplog):
    hub.set(202, '{"message":{"message_id":"m1"}}')
    c = make_client(secrets, hub, app_name="birthdays")
    with caplog.at_level(logging.DEBUG, logger="appplatform.notifs"):
        c.send(basic_message())
        # A failed call (unconfigured) logs the same two attributes.
        bad = make_client(tmp_path_factory.mktemp("empty"), hub, app_name="birthdays")
        with pytest.raises(NotifsUnconfigured):
            bad.send(basic_message())
    lines = [r.getMessage() for r in caplog.records]
    assert len(lines) == 2
    for line in lines:
        assert "app=birthdays " in line and "notifs_app_id=apps_birthdays" in line


def test_log_line_names_dash_without_an_app_name(client, caplog):
    with caplog.at_level(logging.DEBUG, logger="appplatform.notifs"):
        client.send(basic_message())
    assert "app=- " in caplog.records[0].getMessage()


def test_accepted_with_unreadable_body_is_still_success(client, hub):
    hub.set(202, "not json")
    res = client.send(basic_message())
    assert res.status == 202 and res.message_id == "" and res.duplicate is False


def test_key_is_re_read_on_every_call(client, hub, secrets):
    client.send(basic_message())
    write_files(secrets, {"notifs-key": "dak_rotated\n"})
    client.send(basic_message())
    auth = [r.headers["Authorization"] for r in hub.requests]
    assert auth == ["Bearer " + KEY, "Bearer dak_rotated"]


def test_client_secret_and_base_url_are_re_read_too(client, hub, secrets):
    client.send(basic_message())
    write_files(secrets, {"notifs-access-client-secret": "rotated-secret\n", "notifs-base-url": "https://other.example.test/\n"})
    client.send(basic_message())
    assert hub.requests[1].headers["CF-Access-Client-Secret"] == "rotated-secret"
    assert str(hub.requests[1].url) == "https://other.example.test/v1/messages"


@pytest.mark.parametrize(
    "status,body,retryable,message",
    [
        (500, '{"error":"boom"}', True, "boom"),
        (503, '{"error":"personal destinations unavailable"}', True, "personal destinations unavailable"),
        (400, '{"error":"invalid JSON body"}', False, "invalid JSON body"),
        (401, '{"error":"unauthorized"}', False, "unauthorized"),
        (403, "<html>access denied</html>", False, ""),
        (404, '{"error":"user does not exist"}', False, "user does not exist"),
        (422, '{"error":"app has no ntfy publisher"}', False, "app has no ntfy publisher"),
        (429, '{"error":"too many password changes"}', False, "too many password changes"),
        (400, '["not","an","object"]', False, ""),
        (400, '{"error":5}', False, ""),
    ],
)
def test_status_classification(client, hub, status, body, retryable, message):
    hub.set(status, body)
    with pytest.raises(NotifsError) as ei:
        client.send(basic_message())
    assert ei.value.status == status and ei.value.message == message
    assert isinstance(ei.value, NotifsRetryable) is retryable
    assert isinstance(ei.value, NotifsServerError) is retryable
    assert not isinstance(ei.value, NotifsUnconfigured)


def test_error_message_is_capped(client, hub):
    hub.set(400, '{"error":"' + "x" * 1000 + '"}')
    with pytest.raises(NotifsError) as ei:
        client.send(basic_message())
    assert len(ei.value.message) == 200


def test_error_message_cap_never_splits_a_character(client, hub):
    hub.set(400, json.dumps({"error": "é" * 300}))
    with pytest.raises(NotifsError) as ei:
        client.send(basic_message())
    assert ei.value.message == "é" * 100


def test_network_failure_is_retryable_and_names_no_url(client, hub):
    hub.raises = httpx.ConnectError("connection refused: " + BASE_URL)
    with pytest.raises(NotifsRetryable) as ei:
        client.send(basic_message())
    text = str(ei.value)
    assert "example.test" not in text and "refused" not in text
    assert text == "notifs send: network"
    assert ei.value.__cause__ is None


def test_timeout_is_retryable_and_classified(client, hub):
    hub.raises = httpx.ReadTimeout("read timed out")
    with pytest.raises(NotifsRetryable) as ei:
        client.send(basic_message())
    assert str(ei.value) == "notifs send: timeout"


def test_slow_drip_body_hits_the_whole_call_deadline(secrets, monkeypatch):
    now = [0.0]
    monkeypatch.setattr(notifs, "time", type("T", (), {"monotonic": staticmethod(lambda: now[0])}))

    class Drip(httpx.SyncByteStream):
        def __iter__(self):
            for _ in range(5):
                now[0] += 4.0  # each chunk arrives inside any per-phase timeout, the total passes 10 s
                yield b" "

    c = NotifsClient(str(secrets), "apps_birthdays", transport=httpx.MockTransport(lambda r: httpx.Response(202, stream=Drip())))
    with pytest.raises(NotifsRetryable) as ei:
        c.send(basic_message())
    assert str(ei.value) == "notifs send: timeout"


def test_non_ascii_secret_is_a_fixed_text_error_that_does_not_echo_it(secrets, hub, caplog):
    write_files(secrets, {"notifs-access-client-secret": "sécret-ünï\n"})
    c = make_client(secrets, hub)
    with caplog.at_level(logging.DEBUG, logger="appplatform.notifs"):
        with pytest.raises(ValueError) as ei:
            c.send(basic_message())
    assert "cannot build request" in str(ei.value) and "sécret" not in str(ei.value) and "sécret" not in caplog.text


def test_default_client_is_built_without_redirects_and_with_a_10s_timeout(client):
    assert client._http.follow_redirects is False
    assert client._http.timeout == httpx.Timeout(10.0)


@pytest.mark.parametrize("missing", ["notifs-key", "notifs-access-client-id", "notifs-access-client-secret", "notifs-base-url"])
def test_missing_files_are_unconfigured_and_send_nothing(tmp_path, hub, missing):
    files = full_files()
    del files[missing]
    write_files(tmp_path, files)
    c = make_client(tmp_path, hub)
    with pytest.raises(NotifsUnconfigured):
        c.configured()
    with pytest.raises(NotifsUnconfigured):
        c.send(basic_message())
    with pytest.raises(NotifsUnconfigured):
        c.ensure_publisher()
    assert hub.requests == []


@pytest.mark.parametrize("only", ["notifs-access-client-id", "notifs-access-client-secret"])
def test_only_one_access_file_means_no_request(tmp_path, hub, only):
    files = full_files()
    del files["notifs-access-client-id"]
    del files["notifs-access-client-secret"]
    files[only] = "present\n"
    write_files(tmp_path, files)
    with pytest.raises(NotifsUnconfigured):
        make_client(tmp_path, hub).provision(EMAIL)
    assert hub.requests == []


@pytest.mark.parametrize(
    "override",
    [
        {"notifs-key": "\n"},
        {"notifs-key": ""},
        {"notifs-base-url": "notifs-delivery.example.test"},
        {"notifs-base-url": "ftp://x.example.test"},
        {"notifs-base-url": "https://"},
    ],
    ids=["empty key", "zero-byte key", "base url no scheme", "base url ftp", "base url no host"],
)
def test_empty_file_and_bad_base_url_are_unconfigured(tmp_path, hub, override):
    write_files(tmp_path, {**full_files(), **override})
    with pytest.raises(NotifsUnconfigured):
        make_client(tmp_path, hub).configured()
    assert hub.requests == []


def test_non_utf8_file_is_unconfigured(tmp_path, hub):
    write_files(tmp_path, full_files())
    (tmp_path / "notifs-key").write_bytes(b"\xff\xfe\x00bad")
    with pytest.raises(NotifsUnconfigured):
        make_client(tmp_path, hub).configured()


def test_configured_needs_all_four_and_makes_no_request(client, hub, tmp_path_factory):
    client.configured()
    assert hub.requests == []
    # Construction never needs the files either.
    assert NotifsClient(str(tmp_path_factory.mktemp("x") / "absent"), "apps_birthdays") is not None


def test_redirect_is_not_followed(secrets, hub):
    hub.status = 302
    hub.location = "https://stolen.example.test/stolen"
    c = make_client(secrets, hub)
    with pytest.raises(NotifsError) as ei:
        c.send(basic_message())
    assert ei.value.status == 302
    assert len(hub.requests) == 1  # a followed redirect would have been a second request, carrying the credentials


def test_personal_destination_calls(client, hub):
    hub.set(200, '{"personal_destination":{"id":42}}')
    dest_id = client.create_personal_destination(
        EMAIL,
        PersonalDestinationInput(
            label="Family", type="discord", config={"a": "b"}, secrets={"webhook_url": "https://x.example.test/h"}
        ),
    )
    assert dest_id == 42
    hub.set(200, '{"id":42,"deleted":true}')
    client.delete_personal_destination(EMAIL, 42)
    hub.set(200, "{}")
    client.ensure_publisher()

    assert len(hub.requests) == 3
    create, delete, publisher = hub.requests
    body = json.loads(create.content)
    assert create.method == "POST" and create.url.path == "/v1/apps/apps_birthdays/personal-destinations"
    assert body["email"] == EMAIL and body["opt_in"] is True and body["type"] == "discord" and body["label"] == "Family"
    assert body["config"] == {"a": "b"} and body["secrets"] == {"webhook_url": "https://x.example.test/h"}
    assert delete.method == "DELETE" and delete.url.path == "/v1/apps/apps_birthdays/personal-destinations/42"
    # The person goes in the JSON body: an empty DELETE body is a 400.
    assert delete.content == b'{"email":"' + EMAIL.encode() + b'"}'
    assert publisher.method == "POST" and publisher.url.path == "/v1/apps/apps_birthdays/ntfy-publisher"
    assert publisher.content == b"{}"


@pytest.mark.parametrize("answer", ['{"personal_destination":{}}', '{"personal_destination":{"id":0}}', "{}"])
def test_create_without_an_id_is_an_error(client, hub, answer):
    hub.set(200, answer)
    with pytest.raises(NotifsRetryable):
        client.create_personal_destination(EMAIL, PersonalDestinationInput())
    # Unset config and secrets go out as {} (never null).
    raw = hub.requests[0].content.decode()
    assert '"config":{}' in raw and '"secrets":{}' in raw


@pytest.mark.parametrize("answer", ["not json", '{"personal_destination":{"id":"7"}}', '{"personal_destination":{"id":true}}'])
def test_create_with_an_unreadable_answer_is_retryable(client, hub, answer):
    hub.set(200, answer)
    with pytest.raises(NotifsRetryable):
        client.create_personal_destination(EMAIL, PersonalDestinationInput())


def test_provision_and_reset_password(client, hub):
    hub.set(
        200,
        '{"user_id":"u_abc","person_hash":"h","topic_pattern":"t","broadcast_topic":"b","token":"tk_secret","password":"aaaa-bbbb-cccc-dddd"}',
    )
    p = client.provision(EMAIL)
    assert (p.user_id, p.person_hash, p.password) == ("u_abc", "h", "aaaa-bbbb-cccc-dddd")
    assert "aaaa-bbbb" not in repr(p) and "tk_secret" not in repr(p)
    hub.set(200, '{"user_id":"u_abc","app_id":"apps_birthdays"}')
    assert client.provision(EMAIL).password == ""  # a returning person has no password
    hub.set(200, '{"user_id":"u_abc","app_id":"apps_birthdays","password":"eeee-ffff-gggg-hhhh"}')
    r = client.reset_password(EMAIL)
    assert (r.user_id, r.password) == ("u_abc", "eeee-ffff-gggg-hhhh")
    assert "eeee-ffff" not in repr(r)
    hub.set(200, "not json")
    with pytest.raises(NotifsRetryable):
        client.provision(EMAIL)
    hub.set(200, "[]")
    with pytest.raises(NotifsRetryable):
        client.reset_password(EMAIL)
    hub.set(404, '{"error":"user does not exist"}')
    with pytest.raises(NotifsError) as ei:
        client.reset_password(EMAIL)
    assert ei.value.status == 404

    assert len(hub.requests) == 6
    assert hub.requests[0].url.path == "/v1/apps/apps_birthdays/provision"
    assert hub.requests[2].url.path == "/v1/apps/apps_birthdays/reset-password"
    assert hub.requests[0].content == b'{"email":"' + EMAIL.encode() + b'"}'


def test_deliverable_predicate():
    L = LookedUpDestination
    D = DestinationState
    cases = [
        ("enabled and opted in", [L(1, True, True)], [1], {1: D.DELIVERABLE}),
        ("disabled", [L(1, False, True)], [1], {1: D.UNDELIVERABLE}),
        ("not opted in", [L(1, True, False)], [1], {1: D.UNDELIVERABLE}),
        ("absent id", [L(2, True, True)], [1], {1: D.GONE}),
        ("empty list", [], [1, 2], {1: D.GONE, 2: D.GONE}),
        ("extra ids ignored", [L(1, True, True), L(9, True, True)], [1], {1: D.DELIVERABLE}),
        (
            "mixed",
            [L(1, True, True), L(2, False, False)],
            [1, 2, 3],
            {1: D.DELIVERABLE, 2: D.UNDELIVERABLE, 3: D.GONE},
        ),
    ]
    for name, found, ids, want in cases:
        assert deliverable(found, ids) == want, name


def test_lookup_filters_the_response_to_the_asked_ids(client, hub):
    hub.set(
        200,
        '{"person_hash":"h","personal_destinations":['
        '{"id":1,"enabled":true,"opted_in":true},{"id":2,"enabled":false,"opted_in":true},'
        '{"id":3,"enabled":true,"opted_in":false},{"id":9,"enabled":true,"opted_in":true}]}',
    )
    D = DestinationState
    got = client.lookup_personal_destinations(EMAIL, [1, 2, 3, 4])
    assert got == {1: D.DELIVERABLE, 2: D.UNDELIVERABLE, 3: D.UNDELIVERABLE, 4: D.GONE}  # id 9 was not asked about
    assert len(hub.requests) == 1
    req = hub.requests[0]
    # The lookup takes only the person.
    assert req.url.path == "/v1/apps/apps_birthdays/personal-destinations/lookup"
    assert req.content == b'{"email":"' + EMAIL.encode() + b'"}'
    assert client.lookup_personal_destinations(EMAIL, []) == {}
    assert len(hub.requests) == 1  # no ids, no request
    hub.set(200, "not json")
    with pytest.raises(NotifsRetryable):
        client.lookup_personal_destinations(EMAIL, [1])
    hub.set(200, '{"personal_destinations":[5]}')
    with pytest.raises(NotifsRetryable):
        client.lookup_personal_destinations(EMAIL, [1])
    hub.set(200, '{"personal_destinations":null}')
    assert client.lookup_personal_destinations(EMAIL, [1]) == {1: D.GONE}
    hub.set(500, '{"error":"boom"}')
    with pytest.raises(NotifsServerError):
        client.lookup_personal_destinations(EMAIL, [1])


def test_lookup_unconfigured_returns_no_states(tmp_path, hub):
    c = make_client(tmp_path / "absent", hub)
    with pytest.raises(NotifsUnconfigured):
        c.lookup_personal_destinations(EMAIL, [1])
    assert hub.requests == []


def test_destination_state_zero_value_fails_closed():
    s = DestinationState(0)
    assert s is DestinationState.UNDELIVERABLE
    assert s != DestinationState.GONE and s != DestinationState.DELIVERABLE


def fixture_vectors() -> list[tuple[str, str]]:
    out = []
    for line in FIXTURE.read_text().split("\n"):
        if line.strip() == "" or line.startswith("#"):
            continue
        stem, sep, want = line.partition("\t")
        assert sep, f"fixture line {line!r} has no tab"
        out.append((stem, want))
    return out


def test_notifs_app_id_fixture():
    vectors = fixture_vectors()
    assert len(vectors) >= 10
    for stem, want in vectors:
        if want == "REFUSED":
            with pytest.raises(ValueError):
                notifs_app_id(stem)
        else:
            assert notifs_app_id(stem) == want, stem


@pytest.mark.parametrize("stem", ["abc\n", "abc ", "ünï", "a" * 59, "", "-x", "Abc", "a.b"])
def test_notifs_app_id_refuses_more(stem):
    with pytest.raises(ValueError):
        notifs_app_id(stem)


def test_invalid_client_app_id_sends_nothing(secrets, hub):
    c = make_client(secrets, hub, app_id="../evil")
    with pytest.raises(ValueError):
        c.ensure_publisher()
    assert hub.requests == []


def test_trailing_newline_app_id_is_refused(secrets, hub):
    c = make_client(secrets, hub, app_id="apps_birthdays\n")
    with pytest.raises(ValueError):
        c.ensure_publisher()
    assert hub.requests == []


def test_logs_never_contain_secrets_emails_or_urls(secrets, hub, tmp_path_factory, caplog):
    """Runs every method on a success, a status failure and a network failure, and scans what was logged and raised."""
    c = make_client(secrets, hub)
    calls = {
        "send": lambda: c.send(basic_message()),
        "provision": lambda: c.provision(EMAIL),
        "reset": lambda: c.reset_password(EMAIL),
        "create": lambda: c.create_personal_destination(
            EMAIL, PersonalDestinationInput(secrets={"webhook_url": "https://hook.example.test/x"})
        ),
        "delete": lambda: c.delete_personal_destination(EMAIL, 7),
        "lookup": lambda: c.lookup_personal_destinations(EMAIL, [7]),
        "publisher": c.ensure_publisher,
    }
    raised: list[str] = []
    with caplog.at_level(logging.DEBUG, logger="appplatform.notifs"):
        hub.set(
            200,
            '{"personal_destination":{"id":7},"personal_destinations":[],"user_id":"u","message":{"message_id":"m"}}',
        )
        for name, call in calls.items():
            call()
        hub.set(500, '{"error":"' + EMAIL + " leaked " + KEY + '"}')
        statuses = {}
        for name, call in calls.items():
            with pytest.raises(NotifsError) as ei:
                call()
            statuses[name] = ei.value.status
            assert ei.value.__cause__ is None
        hub.raises = httpx.ConnectError(f"refused {BASE_URL} {KEY} {EMAIL}")
        for name, call in calls.items():
            with pytest.raises(NotifsRetryable) as ei:
                call()
            raised.append(str(ei.value))
        hub.raises = None
        empty = make_client(tmp_path_factory.mktemp("empty"), hub)
        with pytest.raises(NotifsUnconfigured):
            empty.ensure_publisher()
        bad = make_client(secrets, hub, app_id="../evil")
        with pytest.raises(ValueError):
            bad.ensure_publisher()
    logged = caplog.text
    assert "notifs call" in logged
    for secret in (KEY, CLIENT_SECRET, CLIENT_ID, EMAIL, "example.test", "Bearer", "leaked", "refused"):
        assert secret not in logged, f"the log contains {secret!r}"
        assert all(secret not in r for r in raised), f"an error text contains {secret!r}"
    assert "status=500" in logged and "op=send" in logged
    # delivery-api's own error text is returned to the caller (the caller's to classify) but never logged.
    assert set(statuses.values()) == {500}
    assert set(statuses) == set(calls)


def test_module_constants():
    assert notifs.NOTIFS_SECRETS_DIR == "/run/platform/secrets"
    assert notifs.NOTIFS_APP_ID_PREFIX == "apps_"
