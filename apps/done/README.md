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

## Schema

Migrations create `user_settings` (per-person time zone, day end, display preferences), `items`, `item_members`
(membership, position and archive state per person), `logs` (per-day counts and notes) and `applied_ops` (idempotency
record for submitted ops). Constraints are checked in the database and mirrored by the caps in `internal/app/caps.go`.
`test_pg.sh` runs the Postgres integration tests against a real database; it needs docker, and it skips without it
unless `REQUIRE_DOCKER=1`, which turns the skip into a failure.

## Settings and items API

All routes are under `/api` (sign-in required, `no-store`). Writes also pass the state-changing guard: `403 cross_site`,
then `415 unsupported_media_type`, then `413 too_large`. Errors are `{"error":"<code>"}`.

| Method | Path | Body | Success | Errors |
|---|---|---|---|---|
| GET | `/api/settings` | none | `200` settings | |
| PATCH | `/api/settings` | partial settings (no `is_default`) | `200` merged settings | `400 invalid` |
| GET | `/api/items` | none | `200 {"items": [...]}` (viewer's order, archived included) | |
| POST | `/api/items` | item input | `201` item | `400 invalid`, `409 too_many_items` |
| GET | `/api/items/{id}` | none | `200` item | `404 not_found` |
| PUT | `/api/items/{id}` | whole item input (last write wins) | `200` stored item | `400 invalid`, `404 not_found`, `409 mode_locked` |
| PUT | `/api/items/{id}/archive` | `{"archived": bool}` | `200` item | `400 invalid`, `404 not_found` |
| PUT | `/api/items/{id}/position` | `{"before_id": int or null}` | `200 {"items": [...]}` | `400 invalid`, `404 not_found`, `409 order_stale` |
| PUT | `/api/items/{id}/sharing` | `{"sharing_mode": "each"\|"together"}` | `200` item (logs never change; only how later reads count them) | `400 invalid` (`field` `sharing_mode`), `404 not_found` |
| GET | `/api/items/{id}/members` | none | `200 {"members": [{"email", "pending"}]}` (join order, viewer included; `pending` = has not opened Done yet) | `404 not_found` |
| POST | `/api/items/{id}/members` | `{"email": string}` | `201` members list (added), `200` (already a member, nothing written) | `400 invalid` (`field` `email`), `404 not_found`, `409 member_limit` (20 people, pending included), `409 member_too_many_items`, `429 rate_limited` (`Retry-After`; shares the member-search budget) |
| DELETE | `/api/items/{id}/members` | `{"email": string}` | `200` members list after the removal (also `200`, unchanged, when the email is not a member). Any member may remove any other, pending or active; for that person it is exactly a leave (membership, logs and applied ops deleted, their remaining order compacted); the item is never deleted | `400 invalid` (`field` `email`, including your own email: leaving is `DELETE /api/items/{id}`), `404 not_found` |
| DELETE | `/api/items/{id}` | empty or `{}` | `200 {"item_deleted": bool}` (leave: removes your membership, your logs and your applied ops, and compacts your remaining order to 0..n-1; the item itself is deleted only when no membership row, pending included, remains) | `400 invalid` (any key, `field` = that key), `404 not_found` |

- Bodies are strict: one JSON object, unknown keys and `null` (except `target_value`, `daily_goal`, `before_id`) are
  `400 invalid`. An invalid response may add `"field"` naming the first failing key. Item input requires `name`,
  `emoji`, `color`, `mode`, `target_kind`; `sharing_mode` is not accepted here (use
  `PUT /api/items/{id}/sharing`).
- `mode_locked`: the item's mode cannot change once it has logs. `too_many_items`: the per-person cap, archived items
  included. `order_stale`: `before_id` is not in the viewer's list; refetch `GET /api/items`. `before_id` is the item to
  move before (`null` = last), indexed over the full list, archived included. A non-member gets `404`, never `403`.
- Settings `is_default` is true until a PATCH that includes `time_zone` has been stored (no row, or the zone was never
  confirmed); a PATCH of other fields leaves it true.

## Logging API

`POST /api/items/{id}/logs` is the one idempotent write behind the tap, backdating, notes and the offline outbox. One
route, the body's `kind` picks the write. Each write is applied once inside the item-locked transaction and its
response is stored per (item, person, `op_id`); a replay returns that stored response with `replayed: true`. Payload
version 1 is frozen: queued device ops replay across deploys.

Body (flat object; unknown keys are `400 invalid` with `field`):

| key | rule |
|---|---|
| `v` | exactly `1` |
| `op_id` | 1..64 characters of `A-Za-z0-9_-` |
| `kind` | `add`, `remove` (once items), `delta`, `set_count` (counts items) or `note` (either) |
| `day` | `YYYY-MM-DD`, not before 2000-01-01 |
| `tapped_at` | RFC 3339, at most 64 bytes |
| `delta` | with `delta` only: nonzero, -999..999 (new count is clamped to 0..999) |
| `count` | with `set_count` only: 0..999 |
| `note` | with `note` only: string or `null`; `""` and `null` clear it; at most 1000 bytes |

A kind-specific key sent with another kind is `400 invalid` naming that key. Validation runs before any store call and
reports the first failure in the order `v`, `op_id`, `kind`, `day`, `tapped_at`, the kind's key.

Check order inside the transaction (a refusal writes nothing):

1. Missing item, non-member or a member who left: `404 not_found`, even for an op id applied earlier.
2. Op id already applied: same payload returns the stored response with `replayed: true`; a different payload is
   `400 invalid` (`field` `op_id`).
3. `tapped_at` older than 90 days: `400 op_expired`.
4. `tapped_at` more than 24 hours ahead of the server: `400 future_tapped_at`.
5. `day` later than tomorrow in the person's own day (their time zone and day end): `400 future_day`. A stored time zone or
   week start that fails to parse is `500 internal` here (after steps 1-4, before any refusal of step 6).
6. Kind not allowed for the item's mode: `400 invalid` (`field` `kind`).
7. Apply, store the op, prune up to 100 applied-op rows older than 91 days.

Response (`200`): `v`, `op_id`, `day`, `done`, `count` (your own), `applied_delta` (your own count after minus before,
after clamping; `0` for a no-op and for `note`), `day_total` (all members in Together mode), `note` (your own, never
another member's), `week` (`{start, progress, target}`, `null` without a target), `goal_reached`, `target_reached`,
`milestone_reached` (10, 50, 100, 250 or 500) and `replayed`. The flags are only set when `day` is the person's today. A
stored response shows the state at the original write; do not apply it as current.

Errors: `401 unauthenticated`, `403 cross_site`, `404 not_found`, `413 too_large`, `415 unsupported_media_type`,
`400 invalid` / `op_expired` / `future_day` / `future_tapped_at` (all permanent). This route never answers 409 or 429.
`408`, `425`, `429`, `5xx` and network failures are transient; anything else is permanent.

Known limitation: a person who leaves and re-joins an item loses their applied-op rows, so a still-queued duplicate of
an earlier op is applied again instead of replayed.

## Member search

`GET /api/members?q=<prefix>` suggests people who have signed in to this app, by the first letters of their email.
Migration `00001_members.sql` creates `members` (`email` lowercase primary key, `first_seen_at`) plus a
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
