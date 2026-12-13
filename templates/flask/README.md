# flask template

An app starting point: a Flask server (gunicorn, psycopg, plain SQL migrations) whose pages are rendered on the server
with Jinja, with htmx swapping HTML fragments. There is no node build. It behaves exactly like
[`go-htmx`](../go-htmx/README.md): notes, the background task, member search and the optional phone-notifications
add-on. Pick `fastapi-react` instead when the page needs rich client state.

## Layout

- `app/`: the Flask app (`main.py` builds it, `run.py` is the startup sequence, `store.py` holds every SQL statement,
  `templates/` the Jinja pages and fragments, `migrations/` the plain `NNNNN_*.sql` files, `static/` the committed
  htmx, `app.js`, `app.css` and favicon).
- `appplatform/`: the shared helper package (config, Access JWT, `/_jobs`, `enqueue()`, the window limiter, request
  guards, the notifs client). **Never edit it inside an app**: it is byte-identical in every Python template and app, and
  `templates/fastapi-react/appplatform/` owns the canonical copy. Change it there first, then copy it to this template
  (`check-template-copies.sh`, part of `make lint`, fails on any drift).
- `devserver.py`: the dev identity entrypoint. It is never copied into the image.
- `Dockerfile`, `app.yaml`, `pyproject.toml`, `uv.lock`, and the `test_*.sh` scripts (Python tests, the `app.js` unit
  test, lock check and the image test).

## Migrations

Migrations live in `app/migrations/*.sql` and are applied in order on start, each in its own transaction, before the
server accepts a request; a failed migration exits non-zero, so the deploy health check fails and the old container is
restored.

**Rule: every migration must stay compatible with the previous version of the app.** A rollback restores the old
container but never reverts the schema, so the old code runs against the new schema. Add columns and tables first, and
remove or rename them in a later release.

## Dependencies

Every dependency is an exact `==` pin in `pyproject.toml`, with the transitive pins in the committed `uv.lock`; the image
installs with `uv sync --frozen --no-dev`. After changing `pyproject.toml`, regenerate the lock with the pinned uv image
(needs docker and network): `make app-lock TEMPLATE=flask` (`APP=<name>` in an app; exactly one). It is the only path
that changes `uv.lock`.

## Golden fragments

`app/tests/golden/` holds byte-identical copies of go-htmx's golden fragments; the Jinja macros render against them, so
the two templates cannot drift apart silently. After a go-htmx view change, copy the regenerated goldens over this
directory (`check-template-copies.sh` fails on any drift).

## Starting an app from this template

`make app-new NAME=<name> PURPOSE="<one line>" TEMPLATE=flask` copies this directory to `apps/<name>/` and replaces the
template's placeholder app name with yours (see [`../README.md`](../README.md)). `app.yaml` supports `access` absent or
`family` only. Access settings are account-specific and never committed: see the go-react template README for
`/etc/platform/access.env`.

## Local development

The image never contains the dev identity code. For local work run `devserver.py`, which serves the real app on port 8080
with one fixed identity taken from `ACCESS_DEV_EMAIL` instead of a Cloudflare Access JWT:

```
ACCESS_DEV_EMAIL=you@example.test python devserver.py   # also needs the DB_*, REDIS_* and secret-file variables
```

`app/` and `appplatform/` never read `ACCESS_DEV_EMAIL` (a test greps for it), and `devserver.py` is excluded from the
image. Tests: `make test-app APP=<name>` (the Python tests, the `app.js` unit test, the lock check, and the final image
against real Postgres and Redis). Jobs follow [`platform/jobs/CONTRACT.md`](../../platform/jobs/CONTRACT.md).

## Server rules

- `GET /healthz` needs no sign-in; every other route needs a Cloudflare Access identity. The server never answers 502,
  503 or 504 itself. The listener port is 8080: one gunicorn worker with four threads, and no access log (it would print
  query strings; the app logs method, path, status and duration itself).
- Every form POST passes the form guard: same-origin only, `application/x-www-form-urlencoded`, at most 4 KiB.
- The CSP forbids inline script and style and `hx-on`; htmx is committed in `app/static/` (see `VERSIONS`; the files
  are go-htmx's, byte for byte). Static files are `Cache-Control: no-cache` with a strong ETag.
- Only fragments the server wrote carry `X-App-Fragment: 1`; `static/app.js` cancels any swap without it and shows a
  message in the trigger's `data-alert` region.
- The phone section (`notifs: true`) needs JavaScript; the notes and task forms also work without it.
- Member search, the phone flow and the `notifs: true` setup behave as in the go-react template README.
