"""Cloudflare Access login-token verification (port of access.go and middleware.go).

`AccessVerifier.verify` accepts only RS256 tokens signed by a key in the team's certs, for this application's audience
and issuer, still current, with an email. Every refusal is an `AccessRejected` carrying a `Reason` class, and the class
is the only detail ever logged: never the token, a claim value or the email. The certs are fetched lazily, and a
refetch for an unknown key id is throttled so a flood of random ids cannot become a flood of requests to Cloudflare.

`verify` blocks (a certs fetch holds a lock for up to FETCH_TIMEOUT), so an async adapter must call it through a
threadpool.

The helper is framework-neutral:`authenticate` is what a request adapter calls, and it answers with the verified
email or None (the adapter then replies `UNAUTHENTICATED_BODY` as `UNAUTHENTICATED_CONTENT_TYPE` with status 401).
"""

import enum
import json
import logging
import math
import re
import ssl
import threading
import time
from collections.abc import Callable
from typing import Any

import httpx
import jwt

from appplatform.config import ConfigError

HEADER = "Cf-Access-Jwt-Assertion"
UNAUTHENTICATED_BODY = b'{"error":"unauthenticated"}'
UNAUTHENTICATED_CONTENT_TYPE = "application/json"

FETCH_TIMEOUT = 10.0  # seconds, bounding a whole certs fetch
IAT_LEEWAY = 60.0  # seconds a token's iat may be ahead of this host's clock
NBF_LEEWAY = 300.0  # seconds a token's nbf may be ahead (go-oidc's allowance)
DEFAULT_MIN_REFETCH = 30.0  # seconds between certs requests
_MAX_JWKS_BYTES = 1 << 20

_TEAM_RE = re.compile(r"^[a-z0-9-]+\.cloudflareaccess\.com$")
_REQUIRED_CLAIMS = ["exp", "iat", "iss", "aud"]

_log = logging.getLogger("appplatform.access")


class Reason(enum.Enum):
    """Why a request was refused. The value is the log text."""

    MISSING = "missing"
    BAD_SIGNATURE = "bad signature"
    EXPIRED = "expired"
    NOT_YET_VALID = "not yet valid"
    WRONG_ISSUER = "wrong iss"
    WRONG_AUDIENCE = "wrong aud"
    NO_EMAIL = "no email"
    KEYS_UNAVAILABLE = "keys unavailable"
    INVALID = "invalid token"


class AccessRejected(Exception):
    """A refused token. `cause` is a fixed word, set only for KEYS_UNAVAILABLE (why the certs could not be had)."""

    def __init__(self, reason: Reason, cause: str = ""):
        self.reason = reason
        self.cause = cause
        super().__init__("access: " + reason.value)


class _FetchFailed(Exception):
    def __init__(self, cause: str):
        self.cause = cause
        super().__init__(cause)


def _classify(exc: BaseException) -> Reason:
    """Map a PyJWT error to a reason class by exception type only (never by message, which echoes claim text).

    The table is ordered most specific first and anything unrecognised is INVALID (fail closed).
    """
    if isinstance(exc, jwt.ExpiredSignatureError):
        return Reason.EXPIRED
    if isinstance(exc, jwt.ImmatureSignatureError):
        return Reason.NOT_YET_VALID
    if isinstance(exc, jwt.InvalidAudienceError):
        return Reason.WRONG_AUDIENCE
    if isinstance(exc, jwt.InvalidIssuerError):
        return Reason.WRONG_ISSUER
    if isinstance(exc, jwt.MissingRequiredClaimError):
        return {
            "iat": Reason.NOT_YET_VALID,
            "iss": Reason.WRONG_ISSUER,
            "aud": Reason.WRONG_AUDIENCE,
        }.get(exc.claim, Reason.INVALID)
    if isinstance(exc, (jwt.InvalidSignatureError, jwt.InvalidAlgorithmError, jwt.DecodeError)):
        return Reason.BAD_SIGNATURE
    return Reason.INVALID


class AccessVerifier:
    """Validates Cf-Access-Jwt-Assertion values for one Access team domain and application audience tag.

    Construction does no network I/O. `jwks_url` and `min_refetch` exist for tests and are never fed from the
    environment. The default HTTP client verifies TLS with `ssl.create_default_context()`, which honours
    `SSL_CERT_FILE`, and never follows redirects.
    """

    def __init__(
        self,
        team_domain: str,
        aud: str,
        *,
        http: httpx.Client | None = None,
        clock: Callable[[], float] = time.time,
        throttle_clock: Callable[[], float] = time.monotonic,
        jwks_url: str | None = None,
        min_refetch: float = DEFAULT_MIN_REFETCH,
    ):
        problems = []
        if not isinstance(team_domain, str) or not _TEAM_RE.match(team_domain):
            problems.append("ACCESS_TEAM_DOMAIN is missing or invalid")
        if not isinstance(aud, str) or aud == "":
            problems.append("ACCESS_AUD is missing")
        if problems:
            raise ConfigError(problems)
        self._aud = aud
        self._issuer = "https://" + team_domain
        self._jwks_url = jwks_url or self._issuer + "/cdn-cgi/access/certs"
        self._clock = clock
        self._throttle_clock = throttle_clock
        self._min_refetch = min_refetch
        self._http = http or httpx.Client(
            verify=ssl.create_default_context(),
            follow_redirects=False,
            timeout=FETCH_TIMEOUT,
        )
        self._lock = threading.Lock()
        self._keys: dict[str, Any] = {}
        self._last_fetch: float | None = None

    def verify(self, token: str) -> str:
        """Return the lowercased, trimmed email of a valid token, or raise AccessRejected."""
        if not token:
            raise AccessRejected(Reason.MISSING)
        try:
            header = jwt.get_unverified_header(token)
        except jwt.PyJWTError:
            raise AccessRejected(Reason.BAD_SIGNATURE) from None
        kid = header.get("kid")
        if header.get("alg") != "RS256" or not isinstance(kid, str) or not kid:
            raise AccessRejected(Reason.BAD_SIGNATURE)
        try:
            key = self._key_for(kid)
        except _FetchFailed as e:
            raise AccessRejected(Reason.KEYS_UNAVAILABLE, e.cause) from None
        if key is None:
            raise AccessRejected(Reason.BAD_SIGNATURE)
        try:
            claims = jwt.decode(
                token,
                key,
                algorithms=["RS256"],
                audience=self._aud,
                issuer=self._issuer,
                leeway=0,
                options={
                    "require": _REQUIRED_CLAIMS,
                    "verify_iat": False,
                    "verify_exp": False,
                    "verify_nbf": False,
                },
            )
        except Exception as e:
            raise AccessRejected(_classify(e)) from None
        # Time claims are checked here against the injected clock, with go-oidc's tolerances.
        now = self._clock()
        exp, iat, nbf = (self._number(claims.get(c)) for c in ("exp", "iat", "nbf"))
        if exp is None or iat is None or (claims.get("nbf") is not None and nbf is None):
            raise AccessRejected(Reason.INVALID)
        if not now <= exp:
            raise AccessRejected(Reason.EXPIRED)
        if nbf is not None and not nbf <= now + NBF_LEEWAY:
            raise AccessRejected(Reason.NOT_YET_VALID)
        if not iat <= now + IAT_LEEWAY:
            raise AccessRejected(Reason.NOT_YET_VALID)
        email = claims.get("email", "")
        if not isinstance(email, str):
            raise AccessRejected(Reason.INVALID)
        email = email.strip().lower()
        if not email:
            raise AccessRejected(Reason.NO_EMAIL)
        return email

    @staticmethod
    def _number(v: Any) -> float | None:
        """A finite JSON number, else None (bool, NaN and Infinity are not numbers here)."""
        if isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v):
            return None
        return float(v)

    def _key_for(self, kid: str) -> Any:
        """The cached key for kid, refetching the certs at most once per min_refetch. None when kid stays unknown."""
        with self._lock:
            key = self._keys.get(kid)
            if key is not None:
                return key
            now = self._throttle_clock()
            if self._last_fetch is not None and now - self._last_fetch < self._min_refetch:
                if self._keys:
                    # Deliberate divergence from Go (which says keys unavailable): with keys cached, a throttled
                    # unknown kid is simply an unknown key.
                    return None
                raise _FetchFailed("throttled")
            self._last_fetch = now
            self._keys = self._fetch()
            return self._keys.get(kid)

    def _fetch(self) -> dict[str, Any]:
        """One certs request, bounded in total by FETCH_TIMEOUT. Failures carry a fixed cause word, never library text."""
        # httpx timeouts are per phase, so a server that drips bytes could outlast them. The request therefore runs in
        # a daemon thread and the caller gives up at the total deadline; the thread ends on its own phase timeouts.
        outcome: list[Any] = []
        done = threading.Event()

        def work() -> None:
            try:
                outcome.append(self._request())
            except _FetchFailed as e:
                outcome.append(e)
            except BaseException:
                outcome.append(_FetchFailed("fetch failed"))
            finally:
                done.set()

        threading.Thread(target=work, daemon=True, name="access-certs-fetch").start()
        if not done.wait(FETCH_TIMEOUT):
            raise _FetchFailed("timeout")
        if isinstance(outcome[0], _FetchFailed):
            raise outcome[0]
        return self._parse_keys(outcome[0])

    def _request(self) -> bytes:
        buf = bytearray()
        headers = {"Accept": "application/json", "Accept-Encoding": "identity"}
        try:
            with self._http.stream("GET", self._jwks_url, headers=headers) as resp:
                if resp.status_code != 200:
                    raise _FetchFailed("fetch failed")
                for chunk in resp.iter_bytes():
                    buf += chunk
                    if len(buf) > _MAX_JWKS_BYTES:
                        raise _FetchFailed("bad response")
        except _FetchFailed:
            raise
        except httpx.TimeoutException:
            raise _FetchFailed("timeout") from None
        except Exception:
            raise _FetchFailed("fetch failed") from None
        return bytes(buf)

    @staticmethod
    def _parse_keys(body: bytes) -> dict[str, Any]:
        try:
            doc = json.loads(body)
            raw = doc["keys"]
            if not isinstance(raw, list):
                raise TypeError
        except Exception:
            raise _FetchFailed("bad response") from None
        keys: dict[str, Any] = {}
        for jwk in raw:
            try:
                if jwk["kty"] != "RSA" or not isinstance(jwk["kid"], str) or not jwk["kid"]:
                    continue
                keys[jwk["kid"]] = jwt.PyJWK.from_dict(jwk, algorithm="RS256").key
            except Exception:
                continue
        if not keys:
            raise _FetchFailed("bad response")
        return keys


def authenticate(verifier: AccessVerifier | None, token: str | None) -> str | None:
    """The request-level check: the verified email, or None after logging the reason class.

    A missing verifier or any unexpected error refuses (fail closed). The token and email are never logged.
    """
    if verifier is None:
        _log.warning("access: rejected request: reason=%s", Reason.INVALID.value)
        return None
    try:
        return verifier.verify(token or "")
    except AccessRejected as e:
        suffix = f" cause={e.cause}" if e.reason is Reason.KEYS_UNAVAILABLE and e.cause else ""
        _log.warning("access: rejected request: reason=%s%s", e.reason.value, suffix)
    except Exception:
        _log.warning("access: rejected request: reason=%s", Reason.INVALID.value)
    return None
