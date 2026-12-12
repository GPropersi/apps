"""ULID generation (the job id format): 26 Crockford base32 characters, a 48-bit millisecond timestamp then 80 random bits."""

import secrets
import time

_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
_MAX_MS = (1 << 48) - 1


def new(ms: int | None = None) -> str:
    """A new ULID. `ms` is the Unix time in milliseconds (default now); the random part comes from `secrets`."""
    if ms is None:
        ms = time.time_ns() // 1_000_000
    if not 0 <= ms <= _MAX_MS:
        raise ValueError("ulid timestamp is out of the 48-bit range")
    value = (ms << 80) | secrets.randbits(80)
    out = []
    for _ in range(26):
        out.append(_ALPHABET[value & 31])
        value >>= 5
    return "".join(reversed(out))
