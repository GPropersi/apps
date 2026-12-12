"""Ports every test in notifs_flow_test.go to notifs_flow.py."""

import re
import threading

import pytest

from appplatform.notifs import (
    Message,
    NotifsError,
    NotifsRetryable,
    NotifsUnconfigured,
    Result,
)
from appplatform.notifs_flow import (
    MSG_NO_DEST_MATCHED,
    MSG_NO_PERSONAL_DST,
    MSG_NO_PUBLISHER,
    TestLimiter,
    is_notifs_err,
    is_notifs_msg,
    notifs_setup_url,
    notifs_status,
    send_with_publisher,
    test_message,
)


def test_setup_url_escapes():
    assert (
        notifs_setup_url("apps_demo", "u_1", "My App")
        == "https://notifs-setup.4irl.app/?app=apps_demo&user=u_1&name=My+App"
    )
    assert (
        notifs_setup_url("a&b", "x y", "café & co")
        == "https://notifs-setup.4irl.app/?app=a%26b&user=x+y&name=caf%C3%A9+%26+co"
    )


def test_classifiers():
    ne = NotifsError(422, "error: " + MSG_NO_PUBLISHER + " (x)")
    wrapped = RuntimeError("send")
    wrapped.__cause__ = ne

    assert notifs_status(wrapped) == 422 and notifs_status(RuntimeError("x")) == 0 and notifs_status(None) == 0
    assert is_notifs_err(wrapped) and is_notifs_err(NotifsUnconfigured()) and is_notifs_err(NotifsRetryable())
    assert not is_notifs_err(RuntimeError("db down")) and not is_notifs_err(None)
    assert is_notifs_msg(wrapped, MSG_NO_PUBLISHER) and not is_notifs_msg(wrapped, MSG_NO_DEST_MATCHED)
    assert not is_notifs_msg(NotifsError(400, MSG_NO_PUBLISHER), MSG_NO_PUBLISHER)  # must be a 422
    assert not is_notifs_msg(RuntimeError(MSG_NO_PUBLISHER), MSG_NO_PUBLISHER) and not is_notifs_msg(None, MSG_NO_PUBLISHER)


def test_message_constants():
    assert MSG_NO_PUBLISHER == "app has no ntfy publisher"
    assert MSG_NO_PERSONAL_DST == "personal destination not available for recipient"
    assert MSG_NO_DEST_MATCHED == "no destination matched"


class Clock:
    def __init__(self):
        self.t = 1000.0

    def __call__(self) -> float:
        return self.t


def test_test_limiter():
    c = Clock()
    lim = TestLimiter(30, c)
    assert lim.allow("a") == (True, 0.0)
    c.t += 10
    ok, wait = lim.allow("a")
    assert not ok and wait == 20
    assert lim.allow("b")[0]
    c.t += 19.5
    assert not lim.allow("a")[0]  # just before the cooldown ends
    c.t += 0.5  # exactly 30 s since "a" was recorded (all steps exactly representable)
    assert lim.allow("a")[0]


def test_test_limiter_prunes_expired():
    c = Clock()
    lim = TestLimiter(30, c)
    lim.allow("a")
    lim.allow("b")
    c.t += 31
    lim.allow("c")
    assert lim.tracked_keys() == 1


def test_test_limiter_concurrent_one_winner():
    lim = TestLimiter(30, Clock())
    wins: list[bool] = []
    start = threading.Barrier(20)

    def worker():
        start.wait()
        wins.append(lim.allow("same")[0])

    threads = [threading.Thread(target=worker) for _ in range(20)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert len(wins) == 20 and wins.count(True) == 1


def test_test_message():
    m = test_message("T", "B", "a@example.test", "ntfy", "ntfy-0123456789abcdef", None, 1700000000000000123)
    assert (m.channel, m.recipient, m.via, m.title, m.body) == ("all", "a@example.test", "ntfy", "T", "B")
    assert re.fullmatch(r"test-ntfy-0123456789abcdef-\d+", m.idempotency_key)
    m2 = test_message("T", "B", "a@example.test", "ntfy", "ntfy-0123456789abcdef", None, 1700000000000000124)
    assert m.idempotency_key != m2.idempotency_key
    long = test_message("T", "B", "r", "personal", "dst-123456-0123456789abcdef", [7], 1700000000000000123)
    assert len(long.idempotency_key) < 200 and all(0x20 <= ord(c) <= 0x7E for c in long.idempotency_key)
    assert long.personal_destination_ids == [7]
    assert test_message("T", "B", "r", "ntfy", "k").idempotency_key.startswith("test-k-")


class StubNotifier:
    def __init__(self, send_errs=(), ensure_err=None):
        self.sends: list[Message] = []
        self.send_errs = list(send_errs)
        self.ensure = 0
        self.ensure_err = ensure_err

    def send(self, m: Message) -> Result:
        self.sends.append(m)
        i = len(self.sends) - 1
        if i < len(self.send_errs) and self.send_errs[i] is not None:
            raise self.send_errs[i]
        return Result(status=202)

    def ensure_publisher(self) -> None:
        self.ensure += 1
        if self.ensure_err is not None:
            raise self.ensure_err


def no_pub() -> NotifsError:
    return NotifsError(422, MSG_NO_PUBLISHER)


M = Message(channel="all", idempotency_key="k", recipient="r")


def test_send_with_publisher_ok_first_time():
    s = StubNotifier()
    res = send_with_publisher(s, M)
    assert res.status == 202 and len(s.sends) == 1 and s.ensure == 0


def test_send_with_publisher_mints_then_resends_with_the_same_key():
    s = StubNotifier([no_pub()])
    res = send_with_publisher(s, M)
    assert res.status == 202 and len(s.sends) == 2 and s.ensure == 1
    assert s.sends[0].idempotency_key == s.sends[1].idempotency_key


def test_send_with_publisher_returns_a_failed_mint():
    s = StubNotifier([no_pub()], ensure_err=NotifsError(429, "slow down"))
    with pytest.raises(NotifsError) as ei:
        send_with_publisher(s, M)
    assert notifs_status(ei.value) == 429 and len(s.sends) == 1


def test_send_with_publisher_second_missing_publisher_is_not_looped():
    s = StubNotifier([no_pub(), no_pub()])
    with pytest.raises(NotifsError) as ei:
        send_with_publisher(s, M)
    assert is_notifs_msg(ei.value, MSG_NO_PUBLISHER) and len(s.sends) == 2 and s.ensure == 1


def test_send_with_publisher_leaves_other_errors_alone():
    other = NotifsError(422, MSG_NO_DEST_MATCHED)
    s = StubNotifier([other])
    with pytest.raises(NotifsError) as ei:
        send_with_publisher(s, M)
    assert ei.value is other and len(s.sends) == 1 and s.ensure == 0


def test_implicit_context_is_not_a_notifs_error():
    try:
        try:
            raise NotifsError(422, MSG_NO_PUBLISHER)
        except NotifsError:
            raise RuntimeError("db down")  # noqa: B904 - the implicit context is the point
    except RuntimeError as err:
        db_err = err
    assert db_err.__context__ is not None
    assert not is_notifs_err(db_err) and notifs_status(db_err) == 0 and not is_notifs_msg(db_err, MSG_NO_PUBLISHER)
