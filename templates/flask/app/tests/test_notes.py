"""Ports go-htmx notes_test.go: the note text rule, the time label, the status alternation (including under concurrency),
GET and POST /notes with and without htmx, and the page's `?queued=1` handling."""

import threading
from contextlib import nullcontext
from datetime import datetime, timedelta, timezone
from urllib.parse import urlencode

import pytest
from psycopg_pool import PoolTimeout

from app.notes import valid_note_text
from app.status import ZERO_WIDTH_SPACE, StatusCounter
from app.views import LIST_FAILED_TEXT, rfc3339_utc, time_label
from fakes import EMAIL
from harness import Harness, form_headers

HX = {"HX-Request": "true"}


def hx_post(hn: Harness, text: str, **extra: str):
    return hn.post_form(("text=" + text).encode(), form_headers(**{"HX-Request": "true", **extra}))


def hx_headers(rec) -> list[str]:
    return [name for name in rec.headers.keys() if name.upper().startswith("HX-")]


# ---- the note text rule ----------------------------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("raw", "want"),
    [
        ("hi", "hi"), ("  hi  ", "hi"), (chr(0xA0) + "hi" + chr(0x3000), "hi"), (chr(0x85) + "hi" + chr(0x2029), "hi"), ("a" * 200, "a" * 200),
        ("é" * 200, "é" * 200), ("\U0001f600" * 200, "\U0001f600" * 200), (" a b ", "a b"),
    ],
)
def test_valid_note_text_accepts_and_trims(raw, want):
    assert valid_note_text(raw) == (want, True)


@pytest.mark.parametrize(
    "raw", ["", "   ", "\t\n", chr(0xA0) + chr(0x3000), "a" * 201, "\U0001f600" * 201, "a\x00b", "\x00", " " + "a" * 201 + " "],
)
def test_valid_note_text_refuses(raw):
    assert valid_note_text(raw) == ("", False)


def test_python_only_whitespace_is_not_trimmed():
    # Go's TrimSpace does not trim U+001C-U+001F, which str.strip() would: the rule is Go's, not Python's.
    assert valid_note_text("\x1chi\x1f") == ("\x1chi\x1f", True)


# ---- the time label ---------------------------------------------------------------------------------------------------


def at(*args: int) -> datetime:
    return datetime(*args, tzinfo=timezone.utc)


@pytest.mark.parametrize(
    ("moment", "label"),
    [
        (at(2026, 12, 9, 14, 48), "Dec 9, 2026, 6:48 AM PST"),  # winter: PST, unpadded day and hour
        (at(2026, 7, 4, 19, 7), "Jul 4, 2026, 12:07 PM PDT"),  # summer: PDT, two-digit minutes
        (at(2026, 1, 15, 8, 5), "Jan 15, 2026, 12:05 AM PST"),  # 00:05 local is 12:05 AM
        (at(2026, 7, 15, 7, 5), "Jul 15, 2026, 12:05 AM PDT"),
        (at(2026, 1, 15, 20, 0), "Jan 15, 2026, 12:00 PM PST"),  # 12:00 local is 12:00 PM
        (at(2026, 7, 15, 19, 0), "Jul 15, 2026, 12:00 PM PDT"),
        (at(2026, 1, 15, 21, 7), "Jan 15, 2026, 1:07 PM PST"),  # 13:07 local is 1:07 PM
        (at(2026, 7, 15, 20, 7), "Jul 15, 2026, 1:07 PM PDT"),
        (at(2026, 1, 2, 3, 4, 5), "Jan 1, 2026, 7:04 PM PST"),  # the local date can be the day before
        (at(2026, 3, 8, 9, 59), "Mar 8, 2026, 1:59 AM PST"),  # the minute before the spring-forward
        (at(2026, 3, 8, 10, 0), "Mar 8, 2026, 3:00 AM PDT"),
        (at(2026, 11, 1, 8, 59), "Nov 1, 2026, 1:59 AM PDT"),  # the minute before the fall-back
        (at(2026, 11, 1, 9, 0), "Nov 1, 2026, 1:00 AM PST"),
        (at(2026, 12, 31, 23, 59), "Dec 31, 2026, 3:59 PM PST"),
    ],
)
def test_the_time_label(moment, label):
    assert time_label(moment) == label


def test_the_time_label_takes_any_zone_and_a_naive_value_as_utc():
    plus_two = datetime(2026, 12, 9, 16, 48, tzinfo=timezone(timedelta(hours=2)))
    assert time_label(plus_two) == "Dec 9, 2026, 6:48 AM PST"
    assert time_label(datetime(2026, 12, 9, 14, 48)) == "Dec 9, 2026, 6:48 AM PST"


def test_the_datetime_attribute_is_rfc3339_utc_never_the_zone():
    assert rfc3339_utc(at(2026, 12, 9, 14, 48)) == "2026-12-09T14:48:00Z"
    assert rfc3339_utc(datetime(2026, 7, 4, 12, 7, 9, 500, tzinfo=timezone(timedelta(hours=-7)))) == "2026-07-04T19:07:09Z"
    hn = Harness()
    hn.post_form(b"text=hi")
    body = hn.get("/notes", headers=HX).get_data(as_text=True)
    assert '<time datetime="2026-01-02T03:04:05Z">Jan 1, 2026, 7:04 PM PST</time>' in body


# ---- the status alternation -------------------------------------------------------------------------------------------


def test_the_status_alternates_plain_and_suffixed():
    counter = StatusCounter()
    out = [counter.next("Note added.") for _ in range(4)]
    assert out == ["Note added.", "Note added." + ZERO_WIDTH_SPACE, "Note added.", "Note added." + ZERO_WIDTH_SPACE]
    assert StatusCounter(start=1).next("x") == "x" + ZERO_WIDTH_SPACE


def test_the_counter_is_per_app_not_module_level():
    first, second = Harness(), Harness()
    assert first.deps.status_counter is not second.deps.status_counter
    first.get("/notes")
    assert "Notes refreshed.</p>" in second.get("/notes").get_data(as_text=True)  # the second app starts fresh


def test_two_identical_statuses_in_a_row_differ_by_a_trailing_u200b():
    hn = Harness()
    first = hx_post(hn, "a").get_data(as_text=True)
    second = hx_post(hn, "b").get_data(as_text=True)
    assert first.endswith("Note added.</p>") and second.endswith("Note added." + ZERO_WIDTH_SPACE + "</p>")


def test_the_alternation_is_shared_by_every_status_region():
    hn = Harness()
    assert hn.get("/notes").get_data(as_text=True).endswith("Notes refreshed.</p>")
    assert hx_post(hn, "a").get_data(as_text=True).endswith("Note added." + ZERO_WIDTH_SPACE + "</p>")


CALLS = 16


def run_concurrently(counter: StatusCounter) -> list[str]:
    out: list[str] = []
    out_lock = threading.Lock()

    def call() -> None:
        value = counter.next("Note added.")
        with out_lock:
            out.append(value)

    threads = [threading.Thread(target=call) for _ in range(CALLS)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(30)
    assert not any(thread.is_alive() for thread in threads)
    return out


def test_concurrent_alternation_production_next_yields_exactly_half_suffixed():
    # The hook runs between the read and the write; under the production lock nobody else can get in there.
    counter = StatusCounter(between_read_and_write=lambda: threading.Event().wait(0.002))
    out = run_concurrently(counter)
    assert len(out) == CALLS and sum(1 for text in out if text.endswith(ZERO_WIDTH_SPACE)) == CALLS // 2


def test_concurrent_alternation_without_the_lock_does_not_alternate():
    # Same hook, but a no-op lock: every thread reads the counter before any writes it, so they all see the same value.
    barrier = threading.Barrier(CALLS, timeout=10)
    counter = StatusCounter(between_read_and_write=barrier.wait, lock=nullcontext())
    out = run_concurrently(counter)
    suffixed = sum(1 for text in out if text.endswith(ZERO_WIDTH_SPACE))
    assert len(out) == CALLS and suffixed != CALLS // 2  # all read 0: none suffixed


def test_concurrent_requests_still_alternate_exactly():
    hn = Harness()
    bodies: list[str] = []
    lock = threading.Lock()

    def request() -> None:
        body = hn.get("/notes").get_data(as_text=True)
        with lock:
            bodies.append(body)

    threads = [threading.Thread(target=request) for _ in range(8)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(30)
    assert len(bodies) == 8
    assert sum(1 for body in bodies if ZERO_WIDTH_SPACE + "</p>" in body) == 4


# ---- GET /notes -------------------------------------------------------------------------------------------------------


def test_get_notes_is_the_list_fragment_with_a_refreshed_status():
    hn = Harness()
    hn.post_form(b"text=first")
    rec = hn.get("/notes")
    body = rec.get_data(as_text=True)
    assert rec.status_code == 200 and rec.headers["X-App-Fragment"] == "1" and "HX-Retarget" not in rec.headers
    assert rec.headers["Content-Type"] == "text/html; charset=utf-8" and "HX-Request" in rec.headers["Vary"]
    assert '<div class="itemtext">first</div>' in body
    assert '<p id="add-status" hx-swap-oob="innerHTML">' in body and "Notes refreshed." in body
    assert "<html" not in body and rec.headers["Cache-Control"] == "no-store"


@pytest.mark.parametrize(("query", "region"), [("?status=task", "task-status"), ("?status=other", "add-status"), ("", "add-status")])
def test_the_status_query_picks_the_status_region(query, region):
    body = Harness().get("/notes" + query).get_data(as_text=True)
    assert f'<p id="{region}" hx-swap-oob="innerHTML">' in body


def test_get_notes_empty_list_says_so():
    assert "No notes yet. Add your first one above." in Harness().get("/notes").get_data(as_text=True)


@pytest.mark.parametrize("hx", [True, False])
def test_get_notes_list_failure_is_a_retargeted_500(hx):
    hn = Harness()
    hn.db.fail_list = RuntimeError("secret-detail")
    rec = hn.get("/notes", headers=HX if hx else None)
    body = rec.get_data(as_text=True)
    assert rec.status_code == 500 and rec.headers["X-App-Fragment"] == "1"
    assert "Couldn't load your notes." in body and "secret-detail" not in body
    assert "Notes refreshed." not in body and "hx-swap-oob" not in body
    if hx:
        assert rec.headers["HX-Retarget"] == "#notes-region" and rec.headers["HX-Reswap"] == "innerHTML"
    else:
        assert hx_headers(rec) == []  # a direct navigation gets the bare fragment


def test_a_failed_list_does_not_consume_a_status_render():
    hn = Harness()
    hn.db.fail_list = RuntimeError("boom")
    hn.get("/notes")
    hn.db.fail_list = None
    assert hn.get("/notes").get_data(as_text=True).endswith("Notes refreshed.</p>")


# ---- POST /notes ------------------------------------------------------------------------------------------------------


def test_post_notes_htmx_adds_and_returns_the_list_with_resets():
    hn = Harness()
    rec = hx_post(hn, "%20%20hello%20%20")
    body = rec.get_data(as_text=True)
    assert rec.status_code == 200 and rec.headers["X-App-Fragment"] == "1" and hx_headers(rec) == []
    assert [(row[1], row[2], row[3]) for row in hn.db.items] == [("hello", EMAIL, "user")]  # trimmed, the viewer, source
    assert '<div class="itemtext">hello</div>' in body
    assert '<input id="newnote"' in body and 'value="" autofocus hx-swap-oob="true"' in body
    assert '<div id="newnote-msg" hx-swap-oob="innerHTML">' in body and "Note added." in body


def test_post_notes_without_htmx_is_303_to_the_page():
    hn = Harness()
    rec = hn.post_form(b"text=hello")
    assert rec.status_code == 303 and rec.headers["Location"] == "/" and rec.get_data() == b""
    assert "X-App-Fragment" not in rec.headers and hx_headers(rec) == []
    assert [row[1] for row in hn.db.items] == ["hello"]


@pytest.mark.parametrize("raw", ["", "%20%20", "a" * 201, "a%00b"])
def test_post_notes_invalid_htmx_is_a_retargeted_422_with_the_field_error(raw):
    hn = Harness()
    rec = hx_post(hn, raw)
    body = rec.get_data(as_text=True)
    assert rec.status_code == 422 and rec.headers["X-App-Fragment"] == "1"
    assert rec.headers["HX-Retarget"] == "#add-alert" and rec.headers["HX-Reswap"] == "innerHTML"
    assert 'aria-invalid="true"' in body and "data-focus" in body and 'hx-swap-oob="true"' in body
    assert "Write something first (up to 200 characters)." in body and "<ul" not in body
    assert hn.db.items == []


def test_post_notes_invalid_htmx_keeps_the_raw_value():
    body = hx_post(Harness(), "%20" + "%3C" * 201 + "%20").get_data(as_text=True)  # too long: escaped and not trimmed
    assert 'value=" ' + "&lt;" * 201 + ' "' in body


@pytest.mark.parametrize("raw", ["", "%20%20", "a" * 201])
def test_post_notes_invalid_without_htmx_is_a_full_page_422_that_keeps_the_value(raw):
    hn = Harness()
    rec = hn.post_form(("text=" + raw).encode())
    body = rec.get_data(as_text=True)
    assert rec.status_code == 422 and "<!DOCTYPE html>" in body and "X-App-Fragment" not in rec.headers
    assert hx_headers(rec) == []
    assert 'aria-invalid="true" autofocus' in body and "Write something first (up to 200 characters)." in body
    assert f'value="{raw.replace("%20", " ")}"' in body
    assert hn.db.items == []


def test_a_non_htmx_422_has_no_hx_headers_and_an_htmx_422_has_them():
    hn = Harness()
    assert hx_headers(hn.post_form(b"text=")) == []
    assert sorted(hx_headers(hx_post(hn, ""))) == ["HX-Reswap", "HX-Retarget"]
    assert "HX-Request" in hn.post_form(b"text=").headers["Vary"]


@pytest.mark.parametrize("error", [RuntimeError("secret-detail"), PoolTimeout("no connection")])
def test_post_notes_create_failure_htmx(error, caplog):
    hn = Harness()
    hn.db.fail_items = error
    rec = hx_post(hn, "hello")
    body = rec.get_data(as_text=True)
    assert rec.status_code == 500 and rec.headers["X-App-Fragment"] == "1"
    assert rec.headers["HX-Retarget"] == "#add-alert" and rec.headers["HX-Reswap"] == "innerHTML"
    assert LIST_FAILED_TEXT in body and "secret-detail" not in body
    assert f"create note failed class={type(error).__name__}" in caplog.text and "secret-detail" not in caplog.text


@pytest.mark.parametrize("error", [RuntimeError("boom"), PoolTimeout("no connection")])
def test_post_notes_create_failure_without_htmx_is_a_full_page_500(error):
    hn = Harness()
    hn.db.fail_items = error
    rec = hn.post_form(b"text=hello")
    body = rec.get_data(as_text=True)
    assert rec.status_code == 500 and "<!DOCTYPE html>" in body and LIST_FAILED_TEXT in body
    assert "X-App-Fragment" not in rec.headers and hx_headers(rec) == []
    assert body != "internal error\n"


def test_post_notes_a_failed_relist_still_answers_with_the_list_error():
    hn = Harness()
    hn.db.fail_list = RuntimeError("boom")
    rec = hx_post(hn, "hello")
    body = rec.get_data(as_text=True)
    assert rec.status_code == 200 and "Couldn't load your notes." in body and "Note added." in body
    assert len(hn.db.items) == 1  # the note was saved


def test_post_notes_with_no_identity_fails_closed():
    hn = Harness()
    rec = hn.open("POST", "/notes", auth=False, headers=form_headers(), body=b"text=hi")
    assert rec.status_code == 401 and hn.db.items == []


# ---- the page ---------------------------------------------------------------------------------------------------------


def test_the_page_has_the_notes_and_task_sections_and_the_list():
    hn = Harness()
    hn.post_form(b"text=%3Cb%3Eone%3C/b%3E")
    body = hn.get("/").get_data(as_text=True)
    assert '<section aria-labelledby="notes-h">' in body and '<section aria-labelledby="task-h">' in body
    assert body.index('id="notes-h"') < body.index('id="task-h"')
    assert '<div class="itemtext">&lt;b&gt;one&lt;/b&gt;</div>' in body and "<b>one</b>" not in body


@pytest.mark.parametrize("error", [RuntimeError("boom"), PoolTimeout("no connection")])
def test_the_page_renders_with_a_list_error(error):
    hn = Harness()
    hn.db.fail_list = error if isinstance(error, RuntimeError) else None
    hn.db.checkout_error = error if isinstance(error, PoolTimeout) else None
    rec = hn.get("/")
    assert rec.status_code == 200 and "Couldn't load your notes." in rec.get_data(as_text=True)
    assert "<!DOCTYPE html>" in rec.get_data(as_text=True)


def test_queued_one_shows_the_queued_status_and_the_refresh_link():
    body = Harness().get("/?queued=1").get_data(as_text=True)
    assert '<div id="task-result"><a class="secondary" href="/">Refresh notes</a></div>' in body
    assert "Queued. It will show up in your notes in a few seconds." in body


@pytest.mark.parametrize("value", ["0", "true", "11", "", " 1", "1 ", "yes", "2"])
def test_any_other_queued_value_is_ignored(value):
    hn = Harness()
    body = hn.get("/?" + urlencode({"queued": value})).get_data(as_text=True)
    assert 'href="/">Refresh notes</a>' not in body and "Queued. It will" not in body


def test_queued_is_read_on_get_only_and_the_first_value_wins():
    hn = Harness()
    assert "Queued. It will" in hn.get("/?queued=1&queued=0").get_data(as_text=True)
    assert "Queued. It will" not in hn.get("/?queued=0&queued=1").get_data(as_text=True)
    rec = hn.post_form(b"text=", path="/notes?queued=1")  # a POST failure page never shows the queued state
    assert rec.status_code == 422 and "Queued. It will" not in rec.get_data(as_text=True)


def test_the_page_is_no_store_and_vary_hx_request():
    rec = Harness().get("/")
    assert rec.headers["Cache-Control"] == "no-store" and "HX-Request" in rec.headers["Vary"]
