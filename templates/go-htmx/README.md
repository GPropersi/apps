# go-htmx template

An app starting point: a Go server (chi, pgx + sqlc, goose) whose pages are rendered on the server with templ, with
htmx swapping HTML fragments. There is no node build. Pick `go-react` instead when the page needs rich client state.

## Migrations

Migrations live in `migrations/*.sql` (goose format) and are embedded in the binary. The server applies them on start,
before it opens the listener; a failed migration exits non-zero, so the deploy health check fails and the old
container is restored.

**Rule: every migration must stay compatible with the previous version of the app.** A rollback restores the old
container but never reverts the schema, so the old code runs against the new schema. Add columns and tables first,
and remove or rename them in a later release.

## Queries (sqlc) and views (templ)

Queries are in `sql/queries.sql`; the generated Go in `internal/app/db/` is committed. After changing either the
queries or the migrations, regenerate with `make app-sqlc APP=<name>` (needs docker).

Pages and fragments are `internal/app/views/*.templ`; the generated `*_templ.go` next to them is committed. After
editing a `.templ` file run `make app-templ APP=<name>`; the app's `test_templ.sh` fails on a stale or missing file.
Never use `templ.Raw`, put the app name literally in a `.templ` file, or import a module package from one: handlers pass
view-model structs and pre-formatted strings.

### Golden fragments

`internal/app/golden_test.go` renders every notes, task and member fragment from the input table
`internal/app/testdata/golden/inputs.json` and compares the bytes with the committed `testdata/golden/<name>.html`.
It guards the notes, task and members views: a `.templ` edit whose goldens were not regenerated fails the test, and
so does a golden with no row in the table or a row with no golden. The flask template carries byte-identical copies
of the goldens under `app/tests/golden/` (`check-template-copies.sh` fails on any drift) and renders its Jinja macros
against them, so the two templates cannot drift apart silently. The test never writes unless it is told to.

An owner who changes a `.templ` view must regenerate the goldens, review the diff and commit them:

    go test ./internal/app -run TestGoldenFragments -update-golden

`test_go.sh` never passes the flag. An app scaffolded from this template keeps the test and the goldens; delete a
fixture row and its `.html` together if you remove a fragment. In a flask app, copy the regenerated goldens over
`app/tests/golden/` as well.

## Starting an app from this template

`make app-new NAME=<name> PURPOSE="<one line>" TEMPLATE=go-htmx` copies this directory to `apps/<name>/` and replaces the
template's placeholder app name with yours (see [`../README.md`](../README.md)). `app.yaml` supports `access` absent or
`family` only. `internal/platform/` is the shared helper package; never edit it inside an app (a lint compares it with
go-react's copy). Access settings are account-specific and never committed: see the go-react template README for
`/etc/platform/access.env`.

## Local development

Run the server with the `dev` build tag, which takes the identity from `ACCESS_DEV_EMAIL` instead of a Cloudflare Access
JWT:

```
ACCESS_DEV_EMAIL=you@example.test go run -tags dev ./cmd/server   # also needs the DB_*, REDIS_* and secret files
```

Never use `-tags dev` in the Dockerfile or any deploy build. Tests: `make test-app APP=<name>` (Go with and without the
`dev` tag, the `app.js` unit test, sqlc and templ drift, and the final image against real Postgres and Redis). Jobs follow
[`platform/jobs/CONTRACT.md`](../../platform/jobs/CONTRACT.md).

Jobs that depend on the date read time through `platform.JobClock{}.Now(ctx)` (or take a `platform.Clock`; use
`platform.ClockFunc` in tests), never `time.Now()`. It is the real time everywhere except a throwaway test instance the
platform started (env `PLATFORM_TEST_INSTANCE=1`, set only by `make host-test up`): there a run given a CONTRACT `now`
sees that instant plus elapsed time, and jobs it enqueues inherit it. Production containers ignore `now` (logged) and
never carry the marker.

## Server rules

- `GET /healthz` needs no sign-in; every other route needs a Cloudflare Access identity. The server never answers 502,
  503 or 504 itself. The listener port is 8080.
- Every form POST passes the form guard: same-origin only, `application/x-www-form-urlencoded`, at most 4 KiB.
- The CSP forbids inline script and style and `hx-on`; htmx is vendored in `internal/app/static/` (see `VERSIONS` and
  the repo's `templates/README.md` for how to bump it).
- Only fragments the server wrote carry `X-App-Fragment: 1`; `static/app.js` cancels any swap without it and shows a
  message in the trigger's `data-alert` region.
- The phone section (`notifs: true`) needs JavaScript; the notes and task forms also work without it.
- Member search, the phone flow and the `notifs: true` setup behave as in the go-react template README.
