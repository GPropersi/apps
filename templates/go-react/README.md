# go-react template

The default app starting point: a Go server (chi, pgx + sqlc, goose) that embeds a Vite + React page.
## Migrations

Migrations live in `migrations/*.sql` (goose format) and are embedded in the binary. The server applies them on start,
before it opens the listener; a failed migration exits non-zero, so the deploy health check fails and the old
container is restored.

**Rule: every migration must stay compatible with the previous version of the app.** A rollback restores the old
container but never reverts the schema, so the old code runs against the new schema. Add columns and tables first,
and remove or rename them in a later release.

## Queries (sqlc)

Queries are in `sql/queries.sql`; the generated Go in `internal/app/db/` is committed. After changing either the
queries or the migrations, regenerate with `make app-sqlc TEMPLATE=go-react` (the pinned generator image; needs
docker).

## Starting an app from this template

`make app-new NAME=<name> PURPOSE="<one line>"` copies this directory to `apps/<name>/` and replaces the template's placeholder
app name with yours (see [`../README.md`](../README.md)). This template supports only `access` absent or `family` in
`app.yaml`: it validates one shared Cloudflare Access audience, and `make lint` refuses `public` and `restricted`.
`internal/platform/` is the shared helper package; never edit it inside an app (a lint compares it with this
directory).

Access settings are account-specific and never committed. Create `/etc/platform/access.env` on the host once
(`ACCESS_TEAM_DOMAIN` and `ACCESS_AUD`); deploy passes them to every app, and an app without them refuses to start.
Deploy also injects `PLATFORM_DOMAIN` (the host's domain, from `/etc/platform/ingress.env`) and `APP_HOSTNAME` (the
label the app is served at: its `hostname:` from `app.yaml`, defaulting to the app name).

## Local development

The production build never compiles the dev identity code. For local work run the Go server with the `dev` build tag, which
takes the identity from `ACCESS_DEV_EMAIL` instead of a Cloudflare Access JWT, and the Vite dev server (which proxies
`/api` and `/healthz` to :8080) from `web/`:

```
ACCESS_DEV_EMAIL=you@example.test go run -tags dev ./cmd/server   # also needs the DB_*, REDIS_* and secret files
npm --prefix web run dev
```

Never use `-tags dev` in the Dockerfile or any deploy build. Tests: `make test-app APP=<name>` (Go with and without the
`dev` tag, the web unit tests, sqlc drift, and the final image against real Postgres and Redis). Jobs follow
[`platform/jobs/CONTRACT.md`](../../platform/jobs/CONTRACT.md); regenerate sqlc with `make app-sqlc APP=<name>`.

Jobs that depend on the date read time through `platform.JobClock{}.Now(ctx)` (or take a `platform.Clock`; use
`platform.ClockFunc` in tests), never `time.Now()`. It is the real time everywhere except a throwaway test instance the
platform started (env `PLATFORM_TEST_INSTANCE=1`, set only by `make host-test up`): there a run given a CONTRACT `now`
sees that instant plus elapsed time, and jobs it enqueues inherit it. Production containers ignore `now` (logged) and
never carry the marker.

## Server

`GET /healthz` needs no sign-in. `/api/*` needs a Cloudflare Access identity. The server never answers 502, 503 or 504
itself, because the edge replaces those bodies with the platform down page. The listener port is 8080.

## Member search

`GET /api/members?q=<prefix>` suggests people who have signed in to this app, by the first letters of their email.
Migration `00003_members.sql` creates `members` (`email` lowercase primary key, `first_seen_at`) plus a
`text_pattern_ops` index; the `recordMember` middleware records the viewer on every authenticated `/api` request, so
people who signed in before this version appear after their next visit. Answer: `200 {"members": [...]}` (never
`null`), byte-order ascending, at most 8, never the viewer. `q` is trimmed and lower-cased; shorter than 2 or longer
than 64 characters, or any character outside printable ASCII, gives `200 {"members": []}` without a query. Matching is
a range (`~>=~` / `~<~`) with Go-computed bounds, so `%`, `_` and `\` are literal. Limit: 60 requests per rolling
minute per viewer (`platform.WindowLimiter`); over it is `429 rate_limited` with `Retry-After`. The typed text is never
logged.

Privacy: a suggestion reveals that an email has signed in to this app. Mitigations: authenticated only, 2-character
minimum, 8-row cap, per-viewer rate limit, no logging of the term.

Enumeration: any signed-in user can still enumerate every email that has signed in, by walking 2-character prefixes
(60 requests per minute, 8 rows each). Adopters who need less exposure can raise the minimum prefix length, lower the
limit, or restrict the endpoint by role.

## Phone notifications

Set `notifs: true` in `app.yaml` to enable `/api/notify/*` (otherwise those paths are the JSON 404). `GET /api/me` returns `{email, notifs, phone?}`, and every `/api` response of the template carries `Cache-Control: no-store`. The ntfy routes are
`POST /api/notify/ntfy` (set up; the password is returned once, a repeat returns `password: null`), `/ntfy/reset` (new
password) and `/ntfy/test` (30 s cooldown per person). If a first setup provisions remotely but the local write then
fails, the answer is 500 and the one-time password is lost: tap Set up again (it returns `password: null` and writes
the missing row), then Generate for a new password.

Destinations (Discord or webhook): `GET /api/notify/destinations`, `POST` (add; at most 10 per person, enforced under a
per-person lock, and a webhook's `signing_secret` is returned once in the 201 and never stored or logged),
`POST /destinations/{id}/check` (clears `stale` when delivery-api says the destination is deliverable again),
`POST /destinations/{id}/test` (30 s cooldown per destination; a rejected send confirmed undeliverable marks the row
stale and answers 409 `destination_stale`) and `DELETE /destinations/{id}`. Delete removes the remote destination
first, then the local row: a failed remote delete answers 500 `notify_unavailable` and keeps the row so you can retry;
a remote 404 counts as already gone, so if the local delete then fails (500) the retry succeeds. `destinations.notifs_id`
deliberately has no foreign key and no UNIQUE, since delivery-api owns the remote id. A destination that a successful
lookup no longer lists was deleted in notifications: `/check` deletes the local row and answers 200 with `gone: true`,
a rejected `/test` deletes it and answers 404 `not_found`, and a failed lookup deletes nothing.

Browser web push (the `webpush` kind). Two routes, both only when `notifs: true`:

- `GET /api/notify/webpush-key` always answers 200 with `{"state":"enabled","public_key":"<key>"}`, `{"state":"disabled"}`
  (the hub has web push off, is an old hub that answers 404 or 405, or no notifier is configured) or
  `{"state":"unavailable"}` (the hub could not be asked or answered something unreadable), so the web can retry instead
  of hiding the feature.
- `POST /api/notify/webpush` registers a browser as a device. Body:
  `{"subscription":{"endpoint","keys":{"p256dh","auth"}},"device":"<label>","replaces":<id, optional>}`. It answers
  201 (new row) or 200 (updated in place) with `{"destination": ..., "phone": ...}`. A repeat registration of the same
  endpoint fingerprint updates that row in place (it wins over `replaces`); `replaces` swaps an expired device for a
  new one and keeps the local id. The row keeps only the endpoint `fingerprint` (32 characters, `hint` is its first 4);
  the endpoint and keys go to the hub and are never stored, logged or returned. Errors: 400 `invalid_subscription`,
  `invalid_label`, `invalid_endpoint`; 404 `not_found` (the `replaces` row is missing, another person's, or gone under
  the lock); 409 `not_webpush` (`replaces` names a Discord or webhook row), `too_many_destinations` (10 per person; an
  update does not count), `webpush_disabled` (no notifier, or the hub has web push off) and `webpush_limit` (the hub's
  own per-person cap); 424 `webpush_unavailable` (the hub is down or errored).

A `webpush` row in `GET /api/notify/destinations` carries two extra fields: `fingerprint` and `expired` (equal to
`stale`, always present). Expiry is detected by the existing Send test rejection, which sets `stale`. Check again,
Remove and Send test answer 409 `destination_changed` when a replace committed after the row was read.

The destination Send test carries a click link back to the app. The address is `NOTIFS_RETURN_URL` when set, else
`https://<APP_HOSTNAME>.<PLATFORM_DOMAIN>/` (both injected by the deploy); it must be an absolute https URL without
userinfo or port and at most 400 characters. When it is unset or rejected the test carries no link, and the startup
line `server starting` logs `return_url` (the value or `unset`) and `return_url_reason` (why it is empty: `unset` or the rejection class). A test
the hub refuses with 401, 403 or 413 answers 500 `notify_unavailable` and logs `destination test refused` with the
destination id and status only. The ntfy Send test carries no link.
