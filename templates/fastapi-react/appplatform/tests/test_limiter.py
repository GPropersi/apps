"""Ports of window_limiter_test.go (names follow the Go tests)."""

import threading

import pytest

from appplatform.limiter import MAX_KEYS, WindowLimiter, retry_after_seconds


class Clock:
    def __init__(self) -> None:
        self.t = 1000.0

    def __call__(self) -> float:
        return self.t


def test_window_limiter_allows_limit_then_refuses() -> None:
    c = Clock()
    lim = WindowLimiter(3, 60, clock=c)
    for i in range(3):
        assert lim.allow("a")[0], f"call {i} refused"
        c.t += 10
    # first hit at t0, now t0+30s: the oldest expires in 30s
    ok, wait = lim.allow("a")
    assert not ok
    assert wait == 30


def test_window_limiter_recovers_after_window() -> None:
    c = Clock()
    lim = WindowLimiter(1, 60, clock=c)
    lim.allow("a")
    c.t += 59.5
    ok, wait = lim.allow("a")
    assert not ok
    assert wait == pytest.approx(0.5)
    c.t += 0.5
    assert lim.allow("a")[0], "refused at exactly the window"


def test_retry_after_seconds() -> None:
    for d, want in [(1.5, 2), (3, 3), (1, 1), (1e-9, 1), (0, 1), (-1, 1)]:
        assert retry_after_seconds(d) == want, d


def test_window_limiter_keys_independent() -> None:
    lim = WindowLimiter(1, 60, clock=Clock())
    lim.allow("a")
    assert lim.allow("b")[0]


def test_window_limiter_prunes() -> None:
    c = Clock()
    lim = WindowLimiter(2, 60, clock=c)
    lim.allow("a")
    lim.allow("b")
    c.t += 61
    lim.allow("c")
    assert lim.tracked_keys() == 1


def test_window_limiter_key_cap() -> None:
    assert MAX_KEYS == 10000  # the default cap, matching maxWindowLimiterKeys in Go
    cap = 50
    c = Clock()
    lim = WindowLimiter(1, 60, clock=c, max_keys=cap)
    for i in range(cap):
        assert lim.allow(f"k{i}")[0], f"key {i} refused"
    ok, wait = lim.allow("unseen")
    assert not ok
    assert wait == 60
    # a tracked key is still evaluated normally (refused by its own limit); nothing was evicted
    assert not lim.allow("k0")[0]
    assert lim.tracked_keys() == cap
    c.t += 60
    assert lim.allow("unseen")[0], "unseen key refused after expiry freed the table"


def test_window_limiter_zero_config_refuses() -> None:
    for lim in (
        WindowLimiter(0, 60, clock=Clock()),
        WindowLimiter(-1, 60, clock=Clock()),
        WindowLimiter(5, 0, clock=Clock()),
        WindowLimiter(5, -1, clock=Clock()),
        WindowLimiter(5, float("nan"), clock=Clock()),
    ):
        ok, wait = lim.allow("a")
        assert not ok
        assert wait > 0


def test_window_limiter_concurrent() -> None:
    lim = WindowLimiter(5, 60, clock=Clock())
    wins: list[bool] = []
    lock = threading.Lock()
    start = threading.Event()

    def worker() -> None:
        start.wait()
        ok, _ = lim.allow("same")
        with lock:
            wins.append(ok)

    threads = [threading.Thread(target=worker) for _ in range(40)]
    for t in threads:
        t.start()
    start.set()
    for t in threads:
        t.join()
    assert sum(wins) == 5
