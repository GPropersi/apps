# node-hono template

An app starting point: a TypeScript [Hono](https://hono.dev) server on Node 24 (`pg` for Postgres, plain SQL migrations)
that serves a Vite + React page. It behaves exactly like [`go-react`](../go-react/README.md) and
[`fastapi-react`](../fastapi-react/README.md): notes, the background task, member search and the optional
phone-notifications add-on.

## Layout

- `app/`: the Hono app (`main.ts` builds it, `run.ts` is the startup sequence, `server.ts` is the entry that owns the
  listener and the shutdown handlers, `store.ts` holds every SQL statement, `migrations/` the plain `NNNNN_*.sql` files,
  `static/` the Vite build output).
- `appplatform/`: the shared helper package (config, Access JWT, `/_jobs`, `enqueue()`, the window limiter, request
  guards, the notifs client). **Never edit it inside an app**: it is byte-identical in every node-hono app, and
  `templates/node-hono/appplatform/` owns the canonical copy. Change it here first, then copy it to each app
  (`make lint` compares the copies and names any that differ).
- `web/`: the React page. `vite.config.ts` writes the build to `app/static`, which the image copies in.
- `devserver.ts`: the dev identity entrypoint. It is never copied into the image.
- `Dockerfile`, `app.yaml`, `package.json`, `package-lock.json`, and the `test_*.sh` scripts (Node tests, web tests, lock
  check and the image test).

## Migrations

Migrations live in `app/migrations/*.sql` and are applied in order on start, each in its own transaction, before the
listener opens; a failed migration exits non-zero, so the deploy health check fails and the old container is restored.

**Rule: every migration must stay compatible with the previous version of the app.** A rollback restores the old
container but never reverts the schema, so the old code runs against the new schema. Add columns and tables first, and
remove or rename them in a later release.

## Dependencies

Every dependency is an exact version in `package.json`, with the transitive pins in the committed `package-lock.json`;
the image installs with `npm ci --omit=dev --ignore-scripts`. After changing `package.json`, regenerate the lock with the
pinned node image (needs docker and network): `make app-lock TEMPLATE=node-hono` (`APP=<name>` in an app; exactly one).
It is the only path that changes `package-lock.json`.

## Starting an app from this template

`make app-new NAME=<name> PURPOSE="<one line>" TEMPLATE=node-hono` copies this directory to `apps/<name>/` and replaces
the template's placeholder app name with yours (see [`../README.md`](../README.md)). This template supports only
`access` absent or `family` in `app.yaml`: it validates one shared Cloudflare Access audience, and `make lint` refuses
`public` and `restricted`.

Access settings are account-specific and never committed. Create `/etc/platform/access.env` on the host once
(`ACCESS_TEAM_DOMAIN` and `ACCESS_AUD`); deploy passes them to every app, and an app without them refuses to start.
Deploy also injects `PLATFORM_DOMAIN` and `APP_HOSTNAME` (the label the app is served at).

## Local development

The image never contains the dev identity code. For local work compile and run `devserver.ts` (git-ignored `.dev/`
output; Node does not map the `.js` import specifiers to `.ts` sources), which serves the real app on port 8080 with one
fixed identity taken from `ACCESS_DEV_EMAIL` instead of a Cloudflare Access JWT, and the Vite dev server (which proxies
`/api` and `/healthz` to :8080) from `web/`:

```
npm ci
npx tsc -p tsconfig.json --noEmit false --outDir .dev
ACCESS_DEV_EMAIL=you@example.test node .dev/devserver.js   # also needs the DB_*, REDIS_* and secret-file variables
npm --prefix web run dev
```

`app/` and `appplatform/` never read `ACCESS_DEV_EMAIL` (a test greps for it), and `devserver.ts` is excluded from the
image. Tests: `make test-app APP=<name>` (the Node tests, the web unit tests, the lock check, and the final image against
real Postgres and Redis). Jobs follow [`platform/jobs/CONTRACT.md`](../../platform/jobs/CONTRACT.md).

## Server

`GET /healthz` needs no sign-in. `/api/*` needs a Cloudflare Access identity, and every `/api` response carries
`Cache-Control: no-store`. The SPA is served for every other path (assets under `/assets/` are immutable, everything
else `no-cache`). The server never answers 502, 503 or 504 itself, because the edge replaces those bodies with the
platform down page. The listener port is 8080, and SIGTERM drains in-flight requests, closes the pool and Redis, and
exits within 10 seconds. The entrypoint caps the V8 heap (`--max-old-space-size=80`) so the process stays inside the
128 MiB container cap.

## Member search

`GET /api/members?q=<prefix>` suggests people who have signed in to this app, by the first letters of their email.
Migration `00003_members.sql` creates `members` (`email` lowercase primary key, `first_seen_at`) plus a
`text_pattern_ops` index; the `/api` middleware records the viewer on every authenticated request, so people who signed in
before this version appear after their next visit. Answer: `200 {"members": [...]}`, byte-order ascending, at most 8,
never the viewer. `q` is trimmed and lower-cased; shorter than 2 or longer than 64 characters, or any character outside
printable ASCII, gives `200 {"members": []}` without a query. Matching is a range (`~>=~` / `~<~`) with computed bounds,
so `%`, `_` and `\` are literal. Limit: 60 requests per rolling minute per viewer; over it is `429 rate_limited` with
`Retry-After`. The typed text is never logged.

Privacy: a suggestion reveals that an email has signed in to this app. Mitigations: authenticated only, 2-character
minimum, 8-row cap, per-viewer rate limit, no logging of the term. Any signed-in user can still enumerate every email
that has signed in by walking 2-character prefixes; adopters who need less exposure can raise the minimum prefix length,
lower the limit, or restrict the endpoint by role.

## Phone notifications

Set `notifs: true` in `app.yaml` to enable `/api/notify/*` (otherwise those paths are the JSON 404, after the 401).
`GET /api/me` returns `{email, notifs, phone?}`. The ntfy routes are `POST /api/notify/ntfy` (set up; the password is
returned once, a repeat returns `password: null`), `/ntfy/reset` (new password) and `/ntfy/test` (30 s cooldown per
person). Destinations (Discord or webhook): `GET /api/notify/destinations`, `POST` (add; at most 10 per person, and a
webhook's `signing_secret` is returned once and never stored or logged), `POST /destinations/{id}/check`,
`POST /destinations/{id}/test` (30 s cooldown per destination) and `DELETE /destinations/{id}`. The behaviour, status
codes and error codes match go-react; see its README for the failure cases (lost one-time password, stale and gone
destinations).
