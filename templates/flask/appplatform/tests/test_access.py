"""Ports every test in access_test.go (and the bearer-less parts of middleware.go) to access.py.

The certs are served by an in-process HTTPS server on 127.0.0.1 with a throwaway CA that the verifier trusts only
through SSL_CERT_FILE, which proves that variable is honoured. Keys and tokens are
generated here; nothing is a real credential.
"""

import base64
import datetime
import hashlib
import hmac
import http.server
import ipaddress
import json
import logging
import ssl
import threading
import time

import httpx
import jwt
import pytest
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID

from appplatform import access
from appplatform.access import AccessRejected, AccessVerifier, Reason
from appplatform.config import ConfigError

TEAM = "acme.cloudflareaccess.com"
AUD = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
EMAIL = "Alice.Secret@Example.com"


def b64(b: bytes) -> str:
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode()


def jb64(obj) -> str:
    return b64(json.dumps(obj).encode())


def _int_b64(n: int) -> str:
    return b64(n.to_bytes((n.bit_length() + 7) // 8, "big"))


class TestKey:
    """A throwaway RSA signing key under a kid."""

    __test__ = False

    def __init__(self, kid: str):
        self.kid = kid
        self.key = rsa.generate_private_key(public_exponent=65537, key_size=2048)

    def jwk(self) -> dict:
        nums = self.key.public_key().public_numbers()
        return {"kty": "RSA", "kid": self.kid, "alg": "RS256", "use": "sig", "n": _int_b64(nums.n), "e": _int_b64(nums.e)}

    def rs256(self, claims: dict, kid: str | None = None) -> str:
        return jwt.encode(claims, self.key, algorithm="RS256", headers={"kid": kid or self.kid})

    def none(self, claims: dict) -> str:
        return jb64({"alg": "none", "typ": "JWT", "kid": self.kid}) + "." + jb64(claims) + "."

    def hs256(self, claims: dict) -> str:
        """The classic confusion attack: an HS256 token whose HMAC key is the RSA public key."""
        der = self.key.public_key().public_bytes(serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo)
        signing = jb64({"alg": "HS256", "typ": "JWT", "kid": self.kid}) + "." + jb64(claims)
        return signing + "." + b64(hmac.new(der, signing.encode(), hashlib.sha256).digest())


def claims(**override) -> dict:
    now = int(time.time())
    c = {"iss": "https://" + TEAM, "aud": [AUD], "exp": now + 3600, "nbf": now - 60, "iat": now - 60, "email": EMAIL}
    for k, v in override.items():
        if v is None:
            c.pop(k, None)
        else:
            c[k] = v
    return c


# ---- throwaway CA and HTTPS certs server --------------------------------------------------------------------------


def _name(cn: str) -> x509.Name:
    return x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, cn)])


def make_ca(cn: str):
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    now = datetime.datetime.now(datetime.timezone.utc)
    cert = (
        x509.CertificateBuilder()
        .subject_name(_name(cn))
        .issuer_name(_name(cn))
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - datetime.timedelta(days=1))
        .not_valid_after(now + datetime.timedelta(days=1))
        .add_extension(x509.BasicConstraints(ca=True, path_length=None), critical=True)
        .add_extension(
            x509.KeyUsage(
                digital_signature=False, content_commitment=False, key_encipherment=False, data_encipherment=False,
                key_agreement=False, key_cert_sign=True, crl_sign=True, encipher_only=False, decipher_only=False,
            ),
            critical=True,
        )
        .add_extension(x509.SubjectKeyIdentifier.from_public_key(key.public_key()), critical=False)
        .sign(key, hashes.SHA256())
    )
    return key, cert


def make_leaf(ca_key, ca_cert):
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    now = datetime.datetime.now(datetime.timezone.utc)
    cert = (
        x509.CertificateBuilder()
        .subject_name(_name("127.0.0.1"))
        .issuer_name(ca_cert.subject)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - datetime.timedelta(days=1))
        .not_valid_after(now + datetime.timedelta(days=1))
        .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
        .add_extension(
            x509.KeyUsage(
                digital_signature=True, content_commitment=False, key_encipherment=True, data_encipherment=False,
                key_agreement=False, key_cert_sign=False, crl_sign=False, encipher_only=False, decipher_only=False,
            ),
            critical=True,
        )
        .add_extension(x509.ExtendedKeyUsage([ExtendedKeyUsageOID.SERVER_AUTH]), critical=False)
        .add_extension(x509.SubjectAlternativeName([x509.IPAddress(ipaddress.ip_address("127.0.0.1"))]), critical=False)
        .add_extension(x509.SubjectKeyIdentifier.from_public_key(key.public_key()), critical=False)
        .add_extension(x509.AuthorityKeyIdentifier.from_issuer_public_key(ca_key.public_key()), critical=False)
        .sign(ca_key, hashes.SHA256())
    )
    return key, cert


@pytest.fixture(scope="module")
def pki(tmp_path_factory):
    d = tmp_path_factory.mktemp("pki")
    ca_key, ca_cert = make_ca("test ca")
    leaf_key, leaf_cert = make_leaf(ca_key, ca_cert)
    other_key, other_cert = make_ca("other ca")
    paths = {"ca": d / "ca.pem", "cert": d / "leaf.pem", "key": d / "leaf.key", "other_ca": d / "other.pem"}
    paths["ca"].write_bytes(ca_cert.public_bytes(serialization.Encoding.PEM))
    paths["other_ca"].write_bytes(other_cert.public_bytes(serialization.Encoding.PEM))
    paths["cert"].write_bytes(leaf_cert.public_bytes(serialization.Encoding.PEM))
    paths["key"].write_bytes(
        leaf_key.private_bytes(
            serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()
        )
    )
    return paths


@pytest.fixture(autouse=True)
def trust_test_ca(pki, monkeypatch):
    """Only SSL_CERT_FILE points at the test CA; this is how the verifier is meant to be told about a CA."""
    monkeypatch.setenv("SSL_CERT_FILE", str(pki["ca"]))
    monkeypatch.delenv("SSL_CERT_DIR", raising=False)


@pytest.fixture(autouse=True)
def capture_log(caplog):
    caplog.set_level(logging.DEBUG)
    return caplog


class JWKSServer:
    """HTTPS certs server. `hits` counts requests; `hang` makes a handler wait without ever answering."""

    def __init__(self, pki, keys, hang=False):
        self.keys = list(keys)
        self.hits = 0
        self.hang = hang
        self._lock = threading.Lock()
        self._release = threading.Event()
        outer = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                with outer._lock:
                    outer.hits += 1
                    body = json.dumps({"keys": [k.jwk() for k in outer.keys]}).encode()
                if outer.hang == "body":
                    try:
                        self.send_response(200)
                        self.send_header("Content-Length", "100000")
                        self.end_headers()
                        self.wfile.write(b'{"keys":')
                        self.wfile.flush()
                    except OSError:
                        return
                    outer._release.wait(30)
                    return
                if outer.hang:
                    outer._release.wait(30)
                    return
                try:
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                except OSError:
                    pass

        self.httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.httpd.daemon_threads = True
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.load_cert_chain(str(pki["cert"]), str(pki["key"]))
        self.httpd.socket = ctx.wrap_socket(self.httpd.socket, server_side=True)
        self.port = self.httpd.server_address[1]
        self.url = f"https://127.0.0.1:{self.port}/cdn-cgi/access/certs"
        self._thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self._thread.start()

    def set_keys(self, *keys):
        with self._lock:
            self.keys = list(keys)

    def close(self):
        self._release.set()
        self.httpd.shutdown()
        self.httpd.server_close()


@pytest.fixture
def serve(pki):
    servers = []

    def start(*keys, hang=False):
        s = JWKSServer(pki, keys, hang=hang)
        servers.append(s)
        return s

    yield start
    for s in servers:
        s.close()


def verifier(url: str, **kw) -> AccessVerifier:
    kw.setdefault("min_refetch", 0)
    return AccessVerifier(TEAM, AUD, jwks_url=url, **kw)


def log_text(caplog) -> str:
    return "\n".join(r.getMessage() for r in caplog.records if r.name == "appplatform.access")


# ---- tests ports --------------------------------------------------------------------------------------------------


def test_valid_token_passes_and_email_is_lowercased(serve):
    k = TestKey("k1")
    v = verifier(serve(k).url)
    assert access.authenticate(v, k.rs256(claims())) == EMAIL.lower()
    assert v.verify(k.rs256(claims(email="  Bob@Example.COM "))) == "bob@example.com"


def test_rejected_tokens(serve, caplog):
    good = TestKey("k1")
    other = TestKey("k1")  # same kid, different key material
    v = verifier(serve(good).url)
    now = int(time.time())
    cases = [
        ("wrong aud", good.rs256(claims(aud=["other"])), Reason.WRONG_AUDIENCE),
        ("wrong iss", good.rs256(claims(iss="https://evil.cloudflareaccess.com")), Reason.WRONG_ISSUER),
        ("expired", good.rs256(claims(exp=now - 3600)), Reason.EXPIRED),
        ("not yet valid (nbf)", good.rs256(claims(nbf=now + 3600)), Reason.NOT_YET_VALID),
        ("issued in the future (iat)", good.rs256(claims(iat=now + 3600)), Reason.NOT_YET_VALID),
        ("missing iat", good.rs256(claims(iat=None)), Reason.NOT_YET_VALID),
        ("missing exp", good.rs256(claims(exp=None)), Reason.INVALID),
        ("alg none", good.none(claims()), Reason.BAD_SIGNATURE),
        ("HS256 signed with the public key", good.hs256(claims()), Reason.BAD_SIGNATURE),
        ("known kid, different signing key", other.rs256(claims()), Reason.BAD_SIGNATURE),
        ("no kid", jwt.encode(claims(), good.key, algorithm="RS256"), Reason.BAD_SIGNATURE),
        ("missing email", good.rs256(claims(email=None)), Reason.NO_EMAIL),
        ("empty email", good.rs256(claims(email="  ")), Reason.NO_EMAIL),
        ("non-string email", good.rs256(claims(email=7)), Reason.INVALID),
        ("service token (common_name, no email)", good.rs256(claims(email=None, common_name="ci.access")), Reason.NO_EMAIL),
        ("garbage", "not-a-jwt", Reason.BAD_SIGNATURE),
    ]
    for name, token, reason in cases:
        caplog.clear()
        assert access.authenticate(v, token) is None, name
        assert "reason=" + reason.value in log_text(caplog), name
        with pytest.raises(AccessRejected) as ei:
            v.verify(token)
        assert ei.value.reason is reason, name


def test_iat_leeway_allows_small_clock_skew(serve):
    k = TestKey("k1")
    v = verifier(serve(k).url)
    now = int(time.time())
    assert v.verify(k.rs256(claims(iat=now + 30))) == EMAIL.lower()
    with pytest.raises(AccessRejected) as ei:
        v.verify(k.rs256(claims(iat=now + 120)))
    assert ei.value.reason is Reason.NOT_YET_VALID


def test_missing_header_and_cookie_only(serve, caplog):
    k = TestKey("k1")
    srv = serve(k)
    v = verifier(srv.url)
    assert access.authenticate(v, None) is None
    assert "reason=" + Reason.MISSING.value in log_text(caplog)
    # The cookie is never read: the verifier API takes only the header value, so a request carrying just the
    # CF_Authorization cookie is a request with no header. The adapter step tests this end to end.
    assert access.HEADER == "Cf-Access-Jwt-Assertion"
    assert access.authenticate(v, "") is None
    assert srv.hits == 0


def test_nil_verifier_fails_closed(caplog):
    assert access.authenticate(None, "anything") is None
    assert "reason=" + Reason.INVALID.value in log_text(caplog)


def test_unexpected_verifier_error_fails_closed(caplog):
    class Broken:
        def verify(self, token):
            raise RuntimeError("boom " + token)

    assert access.authenticate(Broken(), "tok-secret") is None
    assert "reason=" + Reason.INVALID.value in log_text(caplog)
    assert "tok-secret" not in caplog.text


def test_unauthenticated_body_and_content_type_are_json():
    assert access.UNAUTHENTICATED_BODY == b'{"error":"unauthenticated"}'
    assert access.UNAUTHENTICATED_CONTENT_TYPE == "application/json"
    assert json.loads(access.UNAUTHENTICATED_BODY) == {"error": "unauthenticated"}


def test_key_refresh_on_unknown_kid(serve, caplog):
    k1, k2, k3 = TestKey("k1"), TestKey("k2"), TestKey("k3")
    srv = serve(k1)
    v = verifier(srv.url)
    assert access.authenticate(v, k1.rs256(claims())) is not None
    before = srv.hits
    assert access.authenticate(v, k1.rs256(claims())) is not None
    assert srv.hits == before, "a cached key must not refetch"
    # Rotation: the server now also serves k2; the unknown kid triggers a refresh and then validates.
    srv.set_keys(k1, k2)
    assert access.authenticate(v, k2.rs256(claims())) is not None
    assert srv.hits > before, "an unknown kid must refresh the keys"
    # A kid the server never serves stays rejected after the refresh.
    assert access.authenticate(v, k3.rs256(claims())) is None


def test_unknown_kid_flood_is_throttled(serve):
    known, unknown = TestKey("k1"), TestKey("never")
    srv = serve(known)
    v = verifier(srv.url, min_refetch=access.DEFAULT_MIN_REFETCH)
    for i in range(20):
        assert access.authenticate(v, unknown.rs256(claims(), kid=f"rand-{i}")) is None
    assert srv.hits == 1, "20 unknown-kid requests must make one certs request"


def test_ten_distinct_unknown_kids_cause_at_most_one_extra_fetch(serve):
    known, unknown = TestKey("k1"), TestKey("never")
    srv = serve(known)
    v = verifier(srv.url, min_refetch=access.DEFAULT_MIN_REFETCH)
    assert access.authenticate(v, known.rs256(claims())) is not None
    warm = srv.hits
    for i in range(10):
        assert access.authenticate(v, unknown.rs256(claims(), kid=f"rand-{i}")) is None
    assert srv.hits - warm <= 1


def test_refetch_is_allowed_again_after_the_interval(serve):
    k1, k2 = TestKey("k1"), TestKey("k2")
    srv = serve(k1)
    offset = [0.0]
    v = verifier(srv.url, min_refetch=30, throttle_clock=lambda: 1000.0 + offset[0])
    assert access.authenticate(v, k1.rs256(claims())) is not None
    srv.set_keys(k1, k2)
    assert access.authenticate(v, k2.rs256(claims())) is None  # still inside the 30s window
    offset[0] = 31.0
    assert access.authenticate(v, k2.rs256(claims())) is not None


def test_construction_does_no_network_io(serve):
    srv = serve(TestKey("k1"))
    verifier(srv.url, min_refetch=access.DEFAULT_MIN_REFETCH)
    assert AccessVerifier(TEAM, AUD) is not None
    assert srv.hits == 0


def test_unreachable_jwks_is_lazy_then_keys_unavailable(serve, caplog):
    k = TestKey("k1")
    srv = serve(k)
    url = srv.url
    srv.close()  # connections to url are now refused
    v = verifier(url)  # construction against an unreachable URL succeeds
    assert access.authenticate(v, k.rs256(claims())) is None
    text = log_text(caplog)
    assert "reason=" + Reason.KEYS_UNAVAILABLE.value in text
    assert "cause=fetch failed" in text


def test_hung_certs_fetch_is_bounded_by_the_client_timeout(serve, caplog):
    assert access.FETCH_TIMEOUT == 10.0
    srv = serve(hang=True)
    client = httpx.Client(verify=ssl.create_default_context(), follow_redirects=False, timeout=0.3)
    v = verifier(srv.url, http=client)
    start = time.monotonic()
    assert access.authenticate(v, TestKey("k1").rs256(claims())) is None
    assert time.monotonic() - start < 5
    text = log_text(caplog)
    assert "cause=timeout" in text
    assert "reason=" + Reason.KEYS_UNAVAILABLE.value in text


def test_body_that_stalls_after_the_headers_is_bounded_by_the_total_deadline(serve, monkeypatch, caplog):
    monkeypatch.setattr(access, "FETCH_TIMEOUT", 0.5)
    srv = serve(hang="body")
    client = httpx.Client(verify=ssl.create_default_context(), follow_redirects=False, timeout=20)
    v = verifier(srv.url, http=client)
    start = time.monotonic()
    assert access.authenticate(v, TestKey("k1").rs256(claims())) is None
    assert time.monotonic() - start < 8
    assert "cause=timeout" in log_text(caplog)


def test_nbf_within_five_minutes_and_clock_is_injectable(serve):
    k = TestKey("k1")
    v = verifier(serve(k).url)
    now = int(time.time())
    assert v.verify(k.rs256(claims(nbf=now + 120))) == EMAIL.lower()
    with pytest.raises(AccessRejected) as ei:
        v.verify(k.rs256(claims(nbf=now + 600)))
    assert ei.value.reason is Reason.NOT_YET_VALID
    # exp and nbf follow the injected clock, not the system time.
    future = verifier(serve(k).url, clock=lambda: time.time() + 7200)
    with pytest.raises(AccessRejected) as ei:
        future.verify(k.rs256(claims()))
    assert ei.value.reason is Reason.EXPIRED


def test_non_finite_time_claims_are_refused(serve):
    k = TestKey("k1")
    v = verifier(serve(k).url)
    for name in ("iat", "exp", "nbf"):
        with pytest.raises(AccessRejected) as ei:
            v.verify(k.rs256(claims(**{name: float("nan")})))
        assert ei.value.reason is Reason.INVALID, name


def test_ssl_cert_file_is_honoured(serve, pki, monkeypatch, caplog):
    k = TestKey("k1")
    srv = serve(k)
    assert access.authenticate(verifier(srv.url), k.rs256(claims())) is not None
    # Pointed at a CA that did not sign the server certificate, the same fetch must fail verification.
    monkeypatch.setenv("SSL_CERT_FILE", str(pki["other_ca"]))
    caplog.clear()
    assert access.authenticate(verifier(srv.url), k.rs256(claims())) is None
    assert "reason=" + Reason.KEYS_UNAVAILABLE.value in log_text(caplog)


def test_redirects_are_never_followed(pki, caplog):
    hits = []

    class Redirect(http.server.BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            hits.append(self.path)
            self.send_response(302)
            self.send_header("Location", "/elsewhere")
            self.send_header("Content-Length", "0")
            self.end_headers()

    httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Redirect)
    httpd.daemon_threads = True
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.load_cert_chain(str(pki["cert"]), str(pki["key"]))
    httpd.socket = ctx.wrap_socket(httpd.socket, server_side=True)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    try:
        url = f"https://127.0.0.1:{httpd.server_address[1]}/certs"
        assert access.authenticate(verifier(url), TestKey("k1").rs256(claims())) is None
        assert hits == ["/certs"]
        assert "reason=" + Reason.KEYS_UNAVAILABLE.value in log_text(caplog)
    finally:
        httpd.shutdown()
        httpd.server_close()


def test_bad_certs_responses_are_keys_unavailable(serve, caplog):
    k = TestKey("k1")
    srv = serve(k)
    srv.keys = []  # a certs document with no usable key
    assert access.authenticate(verifier(srv.url), k.rs256(claims())) is None
    text = log_text(caplog)
    assert "reason=" + Reason.KEYS_UNAVAILABLE.value in text
    assert "cause=bad response" in text


def test_new_access_verifier_refuses_bad_input():
    for team, aud in [("", AUD), ("https://acme.cloudflareaccess.com", AUD), ("a/b", AUD), (TEAM, "")]:
        with pytest.raises(ConfigError):
            AccessVerifier(team, aud)


def test_crafted_claims_cannot_spoof_the_reason_class(serve, caplog):
    k = TestKey("k1")
    v = verifier(serve(k).url)
    spoof = "oidc: current time before the nbf failed to verify signature: fetching keys"
    assert access.authenticate(v, k.rs256(claims(aud=[spoof]))) is None
    text = log_text(caplog)
    assert "reason=" + Reason.WRONG_AUDIENCE.value in text
    assert "reason=" + Reason.KEYS_UNAVAILABLE.value not in text
    caplog.clear()
    assert access.authenticate(v, k.rs256(claims(iss=spoof))) is None
    assert "reason=" + Reason.WRONG_ISSUER.value in log_text(caplog)


def test_rejection_logs_contain_no_secrets(serve, caplog):
    good = TestKey("k1")
    v = verifier(serve(good).url)
    tokens = [
        good.rs256(claims(exp=int(time.time()) - 3600)),
        good.none(claims()),
        good.hs256(claims()),
        TestKey("k1").rs256(claims()),
        good.rs256(claims(aud=["leaky-audience-value"])),
    ]
    for tok in tokens:
        caplog.clear()
        assert access.authenticate(v, tok) is None
        out = caplog.text
        assert out
        secrets = [*tok.split("."), tok, EMAIL, EMAIL.lower(), "Alice.Secret", "leaky-audience-value", AUD]
        for secret in secrets:
            if secret:
                assert secret not in out, "a log line leaks a secret"
