"""`POST /tasks` (go-htmx `tasks.go`): queue the add-note job."""

import logging

from flask import Flask, Response

from appplatform.enqueue import QueueFull
from app.helpers import deps, is_hx, member_viewer, plain, see_other
from app.responses import fragment, fragment_error, full_page_error
from app.views import TASK_FAILED_TEXT, TASK_QUEUE_FULL_TEXT, TASK_QUEUED_TEXT, render_macro

log = logging.getLogger("app.tasks")


def enqueue_task() -> Response:
    """htmx gets the Refresh notes button plus the out-of-band status; a plain form post gets 303 to `/?queued=1`. A full
    queue is 429 and any other failure 500, both retargeted at #task-alert (no-JS: the full page with the same status)."""
    email = member_viewer()
    if not email:
        return plain(401, "unauthenticated")  # unreachable behind Access; fail closed anyway
    status, message = 0, ""
    try:
        deps().enqueuer.enqueue("add-note", {"by": email})
    except QueueFull:
        log.warning("enqueue refused: queue full job=add-note")
        status, message = 429, TASK_QUEUE_FULL_TEXT
    except Exception as exc:
        log.error("enqueue failed job=add-note class=%s", type(exc).__name__)
        status, message = 500, TASK_FAILED_TEXT
    if message:
        if is_hx():
            return fragment_error(status, "#task-alert", render_macro("task.html", "task_alert_fragment", message))
        return full_page_error(status, task={"alert": message})
    if not is_hx():
        return see_other("/?queued=1")
    return fragment(render_macro("task.html", "task_queued", deps().status_counter.next(TASK_QUEUED_TEXT)))


def register(app: Flask) -> None:
    app.add_url_rule("/tasks", endpoint="tasks", view_func=enqueue_task, methods=["POST"], provide_automatic_options=False)
