"""The status text alternation (go-htmx `statusText`): an aria-live region only announces a change, so two consecutive
identical statuses must differ. Every other status gets a trailing U+200B (zero width space), which a screen reader
does not speak but the live region sees as new text. The counter is one per app instance and lock-guarded, so
concurrent requests still alternate exactly."""

import threading
from collections.abc import Callable
from typing import Any

ZERO_WIDTH_SPACE = "​"


def _no_op() -> None:
    return None


class StatusCounter:
    """Hands out status texts, alternating plain and U+200B-suffixed.

    `between_read_and_write` runs inside `next()` after the counter is read and before it is written, still under the
    lock: a test passes a callable that lets other threads in at exactly that point. `lock` is any context manager; a
    test swaps in a no-op one to show that without the lock the alternation breaks.
    """

    def __init__(self, start: int = 0, between_read_and_write: Callable[[], None] = _no_op, lock: Any = None):
        self._n = start
        self._between = between_read_and_write
        self._lock = lock if lock is not None else threading.Lock()

    def next(self, text: str) -> str:
        with self._lock:
            n = self._n
            self._between()
            self._n = n + 1
        return text + ZERO_WIDTH_SPACE if n % 2 == 1 else text
