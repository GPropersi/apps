# templates/

Starting points for scaffolding new apps. `go-react/` is the default: a Go server (chi, pgx + sqlc, goose) embedding a
Vite + React page, with the Cloudflare Access identity, jobs, Postgres and Redis helpers in `internal/platform/`.
`go-htmx/` is the same Go server with pages built on the server (templ) and htmx swapping HTML fragments, so there is no
node build. Pick `go-react` when the page needs rich client state; pick `go-htmx` for forms and lists. Both ship the
same starter page (notes, a background task, phone notifications) and share the data layer, jobs, Access check and notifs
helpers byte for byte.

`fastapi-react/` and `flask/` are the Python counterparts: a FastAPI server with the same Vite + React page, and a Flask
server with server-rendered pages (Jinja and htmx, no node build). Both run under a pinned CPython from a committed
`uv.lock`, ship the same starter page, and share the `appplatform/` helper package byte for byte. Each has its own README.

`node-hono/` is the TypeScript counterpart: a Hono server on Node 24 serving the same Vite + React page as `go-react`, with
the same notes, background task, member search and phone notifications. Its `appplatform/` helper package ports the
Python one module for module. See its own README.

| Template | Server | Page | Helper package |
|---|---|---|---|
| `go-react` (default) | Go (chi) | Vite + React | `internal/platform/` |
| `go-htmx` | Go (chi, templ) | server-rendered, htmx | `internal/platform/` |
| `fastapi-react` | Python (FastAPI) | Vite + React | `appplatform/` |
| `flask` | Python (Flask) | server-rendered, htmx | `appplatform/` |
| `node-hono` | Node 24 (Hono) | Vite + React | `appplatform/` |

## Scaffolding an app

```
make app-new NAME=<name> PURPOSE="<one line>" [TEMPLATE=go-react|go-htmx|fastapi-react|flask|node-hono] [OWNER=gpropersi]
```

`platform/scaffold/app-new.sh` is offline (no network, ssh or `platform new-db` call; CI's first deploy creates the
database). It validates the name with the registry validator (name rule, `reserved-names.txt`, Postgres identifier rule),
refuses an existing `apps/<name>/` or a name already declared by another `app.yaml`, copies the template into a temp
directory under `apps/`, replaces the template's placeholder app name (`tmplgoreact`, `tmplgohtmx`, `tmplfastapireact`,
`tmplflask` or `tmplnodehono`), writes `owner` and `purpose` into `app.yaml`, and runs `validate-app-yaml.sh`, `check-apps.sh`,
`check-template-copies.sh`, `check-python.sh` and `check-node.sh` against a throwaway scratch git work tree
(those lints read tracked files only). Only if all pass does it rename the directory into `apps/<name>/`; any failure
leaves `apps/` exactly as it was. `git add` the new directory before `make lint`, which reads tracked files.

The go-react placeholder is `tmplgoreact` (go-htmx: `tmplgohtmx`, never in a `.templ` file). It appears in `app.yaml`, the Go module path, `package.json`, `web/index.html` (title),
`web/src/appName.ts` and the Go import paths. In Go files the package identifier becomes `app_<name>` (hyphens as
underscores), so a name such as `go` or `map` never collides with a Go keyword. The string must not appear anywhere else
in a template: `app-new` refuses a scaffold that still carries it, and `internal/platform/` must never name it.

Python templates: `pyproject.toml` and the root package of `uv.lock` take the PEP 503 normalised name (lowercase, runs of
`-`, `_`, `.` as one `-`), which is what `uv lock --check` compares, so the name `py--demo` is `py-demo` there and
`py--demo` everywhere else. The scaffold never copies a `.venv` or `__pycache__`. `make app-rename` reads the template
from the old `app.yaml` and rewrites the same two names (and the fastapi-react web names); a template it does not know is
refused before anything is staged. For node-hono it rewrites the `package.json` name, both lockfiles' top-level and
`packages[""]` names (and nothing else in them), the web package names, `web/src/appName.ts`, `web/index.html` and the
heading literal of `web/src/App.test.tsx`.

## Files a new app rewrites

A scaffold is a working sample (a notes list and one `add-note` job), not a skeleton. The first real app replaces
the sample, and these starter files carry assumptions about it:

- `migrations/00001_init.sql`, `sql/queries.sql` and the generated `internal/app/db/` (run `make app-sqlc APP=<name>`):
  the sample `items` and `job_runs` tables and queries. `migrations/00003_members.sql` (the `members` table that records
  sign-ins, see the template README) is kept: member search depends on it.
- `internal/app/server.go` routes and handlers, and `internal/app/jobs.go` (`Funcs()` and the `add-note` handler);
  `app.yaml` `jobs[]` must keep matching `Funcs()` (`platform.VerifyJobs` fails startup otherwise).
- `internal/app/fakes_test.go` (`fakeStore` implements the sample `db.Querier`; `fakeQueue.Enqueue` and
  `fakeQueue.EnqueueUnique` accept only `add-note`) and the tests that use them (`server_test.go`, `jobs_test.go`, `run_test.go`).
- `test_image.sh`: its job and table assertions (`/_jobs/add-note`, `select count(*) from items`, the `items` rows) and
  the `/api/me` probe.
- `web/src/` pages and tests, `web/index.html`'s title, and `web/public/favicon.svg` (the placeholder icon).

- `app.yaml` `notifs`: absent (false) in the template. Set `notifs: true` to turn on the phone-notification routes and
  the "Phone notifications" section of the web page (see "Reaching 4irl-notifs"); with it absent the routes answer 404
  and the section is hidden.

`internal/platform/` is not rewritten: it is shared and byte-identical (see below).

## Reaching 4irl-notifs (`notifs: true`)

An app that sends notifications (phone push, or a person's Discord or webhook destinations) opts in with `notifs: true`
in `app.yaml` (default false). Only those apps get a `dak_` key written to the host, and it arrives as the files
`/run/platform/secrets/notifs-key`, `notifs-access-client-id`, `notifs-access-client-secret` and `notifs-base-url`
after the platform's manual notifs-exchange workflow has run. The files do not exist on a first deploy, and the app
must be healthy without them.

Use `platform.NewNotifsClient(platform.NotifsSecretsDir, appID)` with `appID` from `platform.NotifsAppID(<notifs_id>)`
with the `notifs_id` read from the embedded `app.yaml` (`platform.DeclaredApp`), never the app name (`abc1234567` ->
`apps_abc1234567`; a missing or invalid `notifs_id` is an error, so notifs stays off). It re-reads the files on every call, so a rotated key needs no restart; construct it
freely, and call `Configured()` (no network) only where a missing key should fail the run, such as a scheduled scan,
before queueing work. Errors are `ErrNotifsUnconfigured`, `ErrNotifsRetryable` (network or 5xx) and `*NotifsError`
(`Status`, delivery-api's message); it logs the operation, status and duration, never a key, email or URL.

`Message.URL` is an absolute https click URL sent as the envelope's `display.url` (the notification opens it when
tapped). An empty URL omits the key; an invalid one (not https, no host, userinfo, over 2048 bytes, relative) is dropped
with a `notifs display url dropped` log line, never the URL, and the message still sends, because the hub would reject
the whole message over a bad `display.url`. `(*NotifsClient).WebPushKey(ctx)` asks whether browser push is on:
`WebPushKeyEnabled` (with the validated `PublicKey`), `WebPushKeyDisabled` (the hub says off, or an old hub answers
404/405) or `WebPushKeyUnavailable` (any other failure or a malformed answer, returned with an error, so a broken hub
never reads as "off"). `ClassifyWebPushRegister(err)` maps a failed webpush registration to `disabled`,
`invalid_endpoint`, `limit` or `unavailable`.

### The phone-notification flow (`notifs: true`)

With `notifs: true` the template also ships a ready phone and destinations flow, so a new app needs no notifs code of
its own. `platform.DeclaredApp(appYAML)` reads `name` and `notifs` from the embedded `app.yaml` (an unparsable file is
logged and treated as false: fail closed). The routes below are registered only when the flag is true; otherwise the
router answers the standard JSON 404. `GET /api/me` reports `{email, notifs, phone?}`, and the web page shows the
section only when `notifs` is true. Every `/api` response of the template (including 401s, and whether or not `notifs` is true) is `Cache-Control: no-store`.

| Route | Purpose |
|---|---|
| `GET /api/notify/destinations` | the person's Discord and webhook destinations (never the URL) |
| `POST /api/notify/ntfy` | set up the phone: setup link plus a one-time password |
| `POST /api/notify/ntfy/reset` | generate a new password (409 `ntfy_not_set_up` before setup) |
| `POST /api/notify/ntfy/test` | send a test to the phone (30 s cooldown, 429 `rate_limited`) |
| `POST /api/notify/destinations` | add a destination (max 10; a webhook signing secret is shown once) |
| `POST /api/notify/destinations/{id}/check`, `/test` | re-check or test one destination (`destination_stale` when it was rejected) |
| `DELETE /api/notify/destinations/{id}` | remove a destination |

The pure helpers live in `internal/platform/` (`notifs_flow.go`: `Notifier`, `NotifsSetupURL`, `TestLimiter`,
`TestMessage`, `SendWithPublisher`; `notifs_destination.go`: `ValidDestination`, `DestinationHint`; `webpush.go`: `ValidPushEndpoint`, `ValidWebPushSubscription`, `CleanDeviceLabel`,
`EndpointFingerprint`, `WebPushInput`, `ClassifyWebPushRegister`; `declared_app.go`:
`DeclaredApp`; `window_limiter.go`: `WindowLimiter`, the rolling-window per-key limiter behind member search), so they
stay byte-identical across apps. The handlers, SQL and wire shapes are the app's own
(`internal/app/`). Per-person state lives in `notifs_users` (the person's ntfy user id, keyed by lowercase email) and
`destinations` (kind, label, hint, stale flag; scoped by email), created by migration `00002_phone_notifications.sql`.
The table exists in every scaffold; it is only used when the flag is on.

If provisioning succeeds but the local write fails, the route answers 500 and the one-time password is lost: tap
"Set up phone" again, then "Generate a new password".

`notifs: true` alone is not enough in production: the host-side notifs key must exist first (the manual notifs-exchange
flow, see `platform/ci/notifs-apps.sh` and `apps/README.md`). Until then the app stays healthy and the notify routes
answer 500 `notify_unavailable`. The scaffold test (`platform/scaffold/test_app_new.sh`) only proves that a `notifs: true`
scaffold builds and passes its Go tests; it does not exercise the key.

Other helpers a scheduled job needs: `Jobs.Queue` (the app's queue client, set by `Run`) with `EnqueueUnique(ctx, job,
key, payload, ttl)` to queue at most one job per key (key matches `[A-Za-z0-9._:-]{1,128}`, ttl 1s to 7 days, else
`ErrInvalidDedupeKey`; the key is stored at `<prefix>jobs:dedupe:<job>:<key>`; an ambiguous LPUSH failure can
double-enqueue, so the consumer must be idempotent), and `platform.ScheduleZone()` (America/Los_Angeles, embedded
zoneinfo) to decide "today" for a daily job.

## Updating the shared helpers

`templates/go-react/internal/platform/` is the single source. It is copied byte-for-byte into every go-react and go-htmx
app and into `templates/go-htmx/internal/platform/` (an app's Docker build context is `apps/<name>/` only, so it cannot
import from `templates/`). `platform/lint/check-template-copies.sh` (run by `make lint`) fails when any such copy
differs from go-react's, listing the differing files. To change a helper: edit the go-react template, then in every
go-react and go-htmx app (and `templates/go-htmx`) run `rm -r <dir>/internal/platform && cp -R
templates/go-react/internal/platform <dir>/internal/platform`. `check-go.sh` also requires each template and app
Dockerfile's `golang` builder (tag and digest) to equal `platform/jobs/Dockerfile`'s.

The Python helper package is `templates/fastapi-react/appplatform/`, the single source: it is copied byte for byte into
`templates/flask/appplatform/` and into every fastapi-react and flask app (the Go rule above, with fastapi-react in
go-react's place; `check-template-copies.sh` enforces it). To change a helper, edit the fastapi-react template and copy
the directory into the others. `check-python.sh` (run by `make lint`) requires every dependency to be pinned
`name==version`, `requires-python` to be `==X.Y.Z`, a committed `uv.lock`, and digest-pinned `uv` and `py-base` stage
aliases that equal fastapi-react's. `make app-lock TEMPLATE=<name>` (or `APP=<name>`, exactly one; needs docker and
network) regenerates `uv.lock` with the pinned uv image against the pinned interpreter.

The Node helper package is `templates/node-hono/appplatform/` (its `testdata/pki` included), the single source for every
node-hono app's `appplatform/`; `check-template-copies.sh` fails when an app's copy differs, and the template's `web/src/`
must equal go-react's file for file (except `appName.ts`). To change a helper, edit the template and copy the directory
over each node-hono app's (`rm -r apps/<name>/appplatform && cp -R templates/node-hono/appplatform apps/<name>/appplatform`).
`check-node.sh` (run by `make lint`) requires exact dependency pins, a committed `lockfileVersion` 3 lock beside each
`package.json`, and a digest-pinned Node base image equal to go-react's `web` stage. `make app-lock TEMPLATE=node-hono`
(or `APP=<name>`; needs docker and network) regenerates `package-lock.json` in the root and in `web/` with the pinned
Node image. The image tests (`test_image.sh`) hand the app container a throwaway CA through `NODE_EXTRA_CA_CERTS`, so the
JWKS fetch trusts it; set that variable the same way for any local run that must reach a service with a private CA.

The go-react, go-htmx, fastapi-react, flask and node-hono templates support `access` absent or `family` only (they validate one
shared Access audience); `check-apps.sh` refuses `access: public` and `access: restricted` for an app of any of them.

`make app-sqlc APP=<name>` (or `TEMPLATE=<name>`) regenerates an app's or template's sqlc Go code with the pinned
generator image.

## go-htmx template

The Go server renders every page and fragment with [templ](https://templ.guide) and htmx swaps the fragments, so the
build has no node stage. The data layer, jobs, Access check, notifs helpers and startup files are copies of go-react's.

Layout: `internal/app/` (handlers: `notes.go`, `tasks.go`, `members.go`, `notify*.go`; `guard.go`, the form guard;
`fragment_error.go`; `server.go`, routes and headers), `internal/app/views/*.templ` (pages and fragments; the generated
`*_templ.go` next to them is committed) and `internal/app/static/` (`app.css`, `app.js`, the vendored `htmx.min.js`,
`VERSIONS`). Files a new app rewrites, besides go-react's list above (migrations, queries, `jobs.go`, fakes,
`test_image.sh`): the handlers and the `views/*.templ` files, `static/app.css`, `static/favicon.svg` and the page title,
which comes from `display_name` in `app.yaml`. The app name never appears literally in a `.templ` file, and views import
no module packages: handlers pass view-model structs and pre-formatted strings.

Routes (all behind the Access check except `/healthz`; an unknown path is a 404 `text/plain`, a wrong method a 405 with
`Allow`; `/notify*` exists only with `notifs: true`):

| Route | Purpose |
|---|---|
| `GET /healthz` | liveness, no sign-in |
| `GET /static/{file}` | embedded files, `no-cache` with a strong `ETag` |
| `GET /` | full page; `?queued=1` shows the queued task message without JavaScript |
| `GET /notes[?status=task]`, `POST /notes` | notes list fragment; add a note (htmx: fragment, no JS: 303 to `/`) |
| `POST /tasks` | queue the background task (htmx: fragment, no JS: 303 to `/?queued=1`) |
| `GET /members?q=` | member search `<option>` fragment (same limits as go-react) |
| `GET /notify[?setup=hidden]`, `POST /notify/ntfy`, `/notify/ntfy/reset`, `/notify/ntfy/test`, `GET /notify/ntfy/reset-confirm` | phone setup, one-time password, test send |
| `POST /notify/destinations`, `/notify/destinations/{id}/check`, `/test`, `/remove`, `GET .../remove-confirm` | destinations |

The form guard (`guard.go`) wraps every form POST (never `/_jobs/*`): the `Origin`, when present, must be this site's own;
`Sec-Fetch-Site` must be `same-origin` (or absent with a passing `Origin`); the body must be
`application/x-www-form-urlencoded` (415 otherwise); the body is capped at 4 KiB (413). A refusal is a short
`text/plain` reply without `X-App-Fragment` and never reaches a handler or the database.

CSP: `default-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'self'`, so there is no
inline script or style and no `hx-on` (htmx `allowEval` is off, its inline indicator style is disabled). htmx is vendored
at `internal/app/static/htmx.min.js` (no CDN); to bump it, replace the file with the release's minified build and update
the version and sha256 in `static/VERSIONS` in the same change. The same-origin `static/app.js` covers what htmx does
not: network errors, an expired session, refused or unexpected replies, copy buttons, focus and the locked-page state.

Error and no-JS contract in short: only fragments the server wrote carry `X-App-Fragment: 1`. 422/409/429/404/500
fragments are swapped, with `HX-Retarget` into the section's persistent alert region (field errors arrive by
out-of-band swaps on the input and its message container); 401/403/413/415 and any 502 or above are non-swapping errors
that `app.js` reports; any other reply without the header has its swap cancelled and gets a generic message. The notes
and task forms work without JavaScript (303 redirects and full-page errors); the phone section needs JavaScript.

`make app-templ TEMPLATE=go-htmx` (or `APP=<name>`, exactly one) regenerates `*_templ.go` with the generator pinned in
`go.mod` (`go tool templ` under the forced `GOTOOLCHAIN`; needs no docker). `templates/go-htmx/test_templ.sh` is the drift
test: it regenerates in a temp copy and fails when a committed `*_templ.go` differs, is orphaned or is missing, and
rejects `templ.Raw`, the placeholder literal and module imports in `.templ` files. The templ pin is `v0.3.1020`, not the
newest release: newer templ versions need Go 1.26.0 or later, which would break the repo's `toolchain` line rule (the
`go` line stays `1.26`). Bump templ together with `GO_VERSION` and the `toolchain` line.

Manual live acceptance (once per template change, with `notifs: true` and a real browser): add a note and see the status
announced; run the task and refresh notes; set up the phone and see the one-time password panel survive other actions
until dismissed; add, check, test and remove a destination; submit an empty note and a bad destination and see the field
errors with the typed text kept; stop the server mid-request and see the network error message; repeat with JavaScript
off for the notes and task forms.

## Tests and CI

The template's own tests are `templates/<name>/test_*.sh` (`test_go.sh` heavy; `test_web.sh`, `test_sqlc.sh` and
`test_image.sh` docker; each carries its `# test-class:` marker). `platform/test/run.sh` discovers them beside
`platform/**/test_*.sh` and `apps/<name>/test_*.sh`, so `make test` (every push to `main`) runs them. On a pull request
`make test-changed` resolves a `templates/**` diff through `platform/test/areas.map` to the `scaffold`, `templates` and
`lint` areas: the template unit tests, the scaffold tests (including the live one, which scaffolds an app and runs it)
and lint, not the full suite. The map also lists `templates` wherever it lists `scaffold`, because those tests read the
same inputs (`go-env.sh`, `GO_VERSION`, `new-db.sh`, `deploy.sh`). The required `ci` check always runs (no workflow-level
`paths:` filter) and decides inside the job.

A scaffolded app is a normal `apps/<name>/`: a change under it selects only that app's `apps/<name>/test_*.sh`, and
`app-deploy-one.yml`'s `test` job runs `make test-app APP=<name>` on the stock runner image. That needs only what the
image provides: Docker (the web, sqlc and image tests run Node, sqlc and the build in pinned containers) and its
preinstalled Go, which downloads the pinned toolchain through `GOTOOLCHAIN`. No Node on the host is needed. The `ci` job's
Go cache key also hashes `templates/*/go.sum` and `apps/*/go.sum`.

Every template that supports background jobs implements the language-neutral contract in
[`platform/jobs/CONTRACT.md`](../platform/jobs/CONTRACT.md): the `enqueue(job, payload)` helper and the
`POST /_jobs/<name>` handler, and passes its conformance checklist.

<!-- Throwaway docs-only change: merging it only produces a main CI run to sample the shard balance. -->

