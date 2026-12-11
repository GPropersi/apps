"""Rolling-window rate limiter (port of window_limiter.go).

At most `limit` calls per key inside any window. Fails closed: a non-positive limit or window refuses everything, and
when the key table is full an unseen key is refused (never evicting a tracked one).
"""

import math
import threading
import time
from collections.abc import Callable

MAX_KEYS = 10000


def retry_after_seconds(seconds: float) -> int:
    """Whole seconds for a Retry-After header: rounded up, minimum 1."""
    return max(1, math.ceil(seconds))


class WindowLimiter:
    def __init__(
        self,
        limit: int,
        window_s: float,
        *,
        max_keys: int = MAX_KEYS,
        clock: Callable[[], float] = time.monotonic,
    ):
        self._limit = limit
        self._window = window_s
        self._max_keys = max_keys
        self._clock = clock
        self._lock = threading.Lock()
        self._hits: dict[str, list[float]] = {}

    def allow(self, key: str) -> tuple[bool, float]:
        """Record a call for `key`. Returns (ok, retry_after_s); retry_after_s is 0 when allowed, else the time until
        the oldest call in the window expires (the whole window when the key cap refuses an unseen key)."""
        if not self._window > 0:  # also refuses NaN
            return False, 1.0  # misconfigured: still a positive retry-after
        if not self._limit > 0:
            return False, self._window
        with self._lock:
            now = self._clock()
            cutoff = now - self._window
            for k in list(self._hits):
                ts = [t for t in self._hits[k] if t > cutoff]
                if ts:
                    self._hits[k] = ts
                else:
                    del self._hits[k]
            ts = self._hits.get(key)
            if ts is None and len(self._hits) >= self._max_keys:
                return False, self._window
            if ts is not None and len(ts) >= self._limit:
                return False, ts[0] + self._window - now
            self._hits.setdefault(key, []).append(now)
            return True, 0.0

    def tracked_keys(self) -> int:
        with self._lock:
            return len(self._hits)
