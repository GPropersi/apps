# platform/registry/

The per-app registry: every app carries one `apps/<name>/app.yaml`, and the validator rejects anything the
schema does not list (a typo is an error, never ignored).

| File | Role |
|---|---|
| `validate-app-yaml.sh <file>...` | Validator. Exit 0 valid, 1 invalid (one `file: reason` line per problem), 2 usage. |
| `validate-tracked.sh` | Validates every tracked `apps/*/app.yaml` of the current repo; passes with none. Run by `make lint`. |
| `app-ls.sh [--live-from FILE]` | App listing behind `make app-ls` (registry only, offline) and `make host-app-ls HOST=<alias>` (registry joined with `platform ls` output). |
| `app-which.sh <text>` | Lookup behind `make app-which Q=<text>` (offline): which app an id, topic, name, old name, address or database name belongs to ("Finding an app from an id" below). |
| `reserved-names.txt` | Refused app names. Also read on the host by `platform new-db`, and embedded by the jobs runner (`platform/jobs/internal/registry/reserved-names.txt` must be an exact copy; a Go test fails on drift). |
| `app.yaml.example` | A valid example. Copy it to `apps/<name>/app.yaml` and edit. |
| `test_*.sh` | Offline tests (`make test`). |

The file is written in the small YAML subset read by `platform/lib/yaml-subset.sh`: 2-space indentation, plain
`key: value` lines, no flow collections, no inline comments, quoted values without backslashes or inner quotes.

## Fields (`schema_version: 1`)

| Key | Required | Rule |
|---|---|---|
| `schema_version` | yes | Exactly `1`, unquoted. A newer version fails closed. |
| `name` | yes | `^[a-z][a-z0-9-]{1,30}$`, equal to the parent directory name (the file must be a regular file, a symlinked `app.yaml` is refused), not in `reserved-names.txt`, at most 26 characters (`name over 26 characters`) so `<name>-test` always fits, and not ending in `-test` (`name ends in -test (reserved for test instances)`: `<app>-test` is the throwaway test instance's identity, created only by the root-run test tooling). Its Postgres identifier (`-` becomes `_`) must not start with `pg_` or equal `postgres`, `template0`, `template1` or `public`. |
| `owner` | yes | A short handle, `^[a-z][a-z0-9-]{1,30}$`. Never an email address (the repo is public). |
| `purpose` | yes | One line, not blank or only whitespace, at most 120 characters. |
| `template` | yes | One of `go-react`, `go-htmx`, `fastapi-react`, `flask`, `node-hono`. |
| `memory_cap` | yes | A number of MiB with the unit `m`, from `16m` to `512m`. |
| `port` | yes | Integer 1 to 65535, unquoted. |
| `health_path` | no | Starts with `/`; only letters, digits and `. _ ~ / % -` after it. Also gates routing: keep it cheap, unauthenticated and answering 2xx or 3xx within 3s, because Traefik probes it every 5s and a failing or slow response drops the app to the down page until it recovers. |
| `access` | no | `family` (default when absent), `public` or `restricted`. Records intent only: no email lists belong in the file. |
| `notifs_id` | lint (every app) | The app's permanent 4irl-notifs id: `^[a-z][a-z0-9]{9}$` for new apps (`make app-new` generates it; legacy stems `^[a-z0-9][a-z0-9_]{0,57}$` such as `birthdays` are kept). The hub app_id is `apps_<notifs_id>`, never derived from the name, so a rename does not touch the hub. Immutable: `make lint` (`check-notifs-ids.sh`) refuses a change or removal against the merge base, and a duplicate. The one exception is a change the hub has already made by an operator rename, listed with its reason in `platform/lint/notifs-id-changes.txt` as `<app-name> <old-id> <new-id>` (all three must match; a removal is never exempt; a malformed line fails the lint; delete the entry in a follow-up PR once the change has merged). Validators accept it as optional so the host can be reinstalled before the first app carries one. |
| `display_name` | no | Human-readable name (1-60 characters from letters, digits, space and `.,'!&+-`, starting with a letter or digit), default the name. Sent to 4irl-notifs by the notifs-exchange workflow; cosmetic and editable. |
| `previous_names` | no | List of names the app used before a rename. Each is a valid app name, never the current name, and no other app may use it as its name or hostname (an app may reclaim its own). |
| `notifs` | no | `true` or `false` (default `false`), unquoted. `true` opts the app in to 4irl-notifs: only then does `platform notifs-key <app>` accept a key for it (see `../data/README.md`). The jobs runner accepts and ignores it. Anything else (`yes`, `1`, a quoted value) is an error. |
| `hostname` | no | Public web address label: the app is served at `Host(<hostname>.<domain>)`. Must match `^[a-z][a-z0-9-]{1,30}$`, not be reserved, and not equal the app's own `name` (omit the key to serve at the name). Unique across apps and not another app's name, enforced by `make lint` and deploy. Absent = served at `name`. Internal ids (router, service, container, DB, registry dir) stay on `name`. Rollout order: the host installers are re-run before any app sets it. |
| `jobs` | no | A non-empty list of maps (below). |
| `volumes` | no | A non-empty list of 1 to 4 maps (below). |

Unknown top-level keys, duplicate keys and wrong types are errors.

### Choosing `memory_cap`

Set the cap to about twice the app's peak working set. The status page shows only the current used figure and cap of
each app, so note the highest used value you see over a week and double it. Below `16m` or above `512m` the
validator already refuses. The page flags an app at 90% or more of its cap as near-cap (a note on the page only, never
an alert); when you see it, raise `memory_cap`.

<!-- limits-doc: AppNearCapPct=90 -->

### `jobs[]`

| Key | Required | Rule |
|---|---|---|
| `name` | yes | `^[a-z][a-z0-9_-]{0,62}$`, unique within the app. |
| `schedule` | no | A **quoted** 5-field cron string (`"0 7 * * *"`). Omit for a job that is only enqueued. |
| `timeout` | yes | A number with the unit `s`, `m` or `h`, greater than zero and at most 1 hour. |
| `catch_up` | no | `true` or `false` (unquoted), default `false`. |

Unknown keys inside a job are errors.

### `volumes[]`

A non-empty list of 1 to 4 maps. Deploy creates each as the Docker volume `app_<app>_<name>` (labelled
`platform.app=<app>` and `platform.volume=<name>`) and mounts it at `path`; `rm-db --stop` deletes it.

| Key | Required | Rule |
|---|---|---|
| `name` | yes | `^[a-z][a-z0-9-]{0,30}$`, unique within the app. |
| `path` | yes | Absolute, `^/data(/[a-z0-9._-]+)*$`, no `.` or `..` segment, unique, and not inside another volume's path. |

Unknown keys inside an entry are errors. The jobs runner's parser applies the same rules.

## Jobs

The shared jobs runner runs every declared job by calling the app's `POST /_jobs/<name>`. The validator accepts
exactly the cron the runner will run; the fixture `cron-cases.table` is read by both the validator test and the
runner's parser test. How an app enqueues a job and answers `POST /_jobs/<name>` is specified in
[`platform/jobs/CONTRACT.md`](../jobs/CONTRACT.md).

**Cron grammar.** Five fields: minute `0-59`, hour `0-23`, day-of-month `1-31`, month `1-12`, day-of-week `0-7`.
Each field is a comma list of `*`, `N` or `N-M` (with `N <= M`), optionally followed by `/step` after `*` or a
range. A step is at least 1 and at most the field's maximum minus its minimum (59 for minutes, 23 for hours). No leading zeros, names (`mon`), macros
(`@daily`), `?`, `L` or `#`.

**Scheduling semantics.**
- **Zone:** schedules are evaluated in `BACKUP_WINDOW_TZ` from the backup `window.env` (America/Los_Angeles), the one
  platform zone, so the backup window and the schedules cannot disagree.
- **Day rule (Vixie cron):** day-of-week `0` and `7` both mean Sunday. When both day-of-month and day-of-week are
  restricted (not `*`), a day matches if **either** matches.
- **Daylight saving:** a fire time inside the spring-forward gap does not run that day; a time in the repeated autumn
  hour runs once, at its first occurrence.
- **Second offset:** each job fires at its cron minute plus a fixed offset of `fnv1a32("<app>/<job>") mod 60`
  seconds, so jobs on the same minute do not start together.
- **Enqueue-only jobs:** a job with no `schedule` runs only when the app enqueues it.
- **`timeout`:** applies to both triggers (scheduled and queued); the runner's HTTP deadline is the timeout.
- **Catch-up:** a missed scheduled run is skipped unless `catch_up: true`, in which case it runs once when the
  runner is back (or, if it fell inside the backup window, once at the window's end plus the offset). Without
  `catch_up`, a fire inside the backup window (or whose timeout would cross its start) is skipped and logged.

## Host registry

Rollout order: `deploy.sh` hard-requires the host claims lock (`make host-data ... install`) and
`/opt/platform/deploy/registry/check-unique-hosts.sh` (`make host-deploy-user ... install`). This gates every app's
deploy and rollback, not only apps that set `hostname:`. On a host that already runs the platform, re-run
`host-data`, then `host-deploy-user`, then `host-ingress` (in that order) before the next app deploy.

A rename in flight is not a claim clash: while `make app-rename`'s old app is still registered on the host, its name equals
the new app's `previous_names` entry; the checker allows exactly that case (the old app's own name, and both entries carry the
same `notifs_id`; because `notifs_id` is public in this repo, a reviewer treats a `notifs_id` shared by two apps as a rename in
flight and checks it is one). Re-run `make host-deploy-user` (the embedded checker changed) before the first rename deploy.

The runner reads `/var/lib/platform/registry/<app>/app.yaml` and reloads when it changes. Step 10's deploy writes
that file atomically (temp file, then rename) and removes the directory when an app is removed. The file must pass
`validate-app-yaml.sh`, and `name` must equal the directory name. The name `jobs` is reserved and cannot be an app.

## `platform ls` output contract

`platform ls` (the dispatcher subcommand, run on the host; no registry there) prints stable TSV, **one row per
app**, sorted by app name, three columns: `app<TAB>state<TAB>health`. Scripts that read the host's app list depend on this format.

| Column | Values |
|---|---|
| `app` | The `platform.app` label value, matching `^[a-z][a-z0-9-]{1,30}$`. |
| `state` | `running` only if every container of the app (stopped ones included) is running. Otherwise the most severe non-running state: `restarting` > `dead` > `exited` > `paused` > `created`. A state outside that list (for example `removing`) ranks above all and is printed verbatim. The result never depends on `docker ps` ordering. |
| `health` | The worst across the app's containers, read from the `Status` text: `unhealthy` > `starting` > `healthy`, else `none`. |

Empty output with exit 0 means no labelled containers. A `docker ps` failure or an unparseable row exits 1 with an
error line on stderr and no rows, so an empty rc-0 result never hides a failure.

## `app-ls.sh` table

Columns `APP DISPLAY_NAME APP_ID OWNER TEMPLATE MEM ACCESS STATE`. DISPLAY_NAME is the `display_name` key (default the
name); APP_ID is `apps_<notifs_id>`, or `-` for an app with no `notifs_id`. STATE is `-` offline; with live input it is `<state>` or
`<state> (<health>)` when health is not `none` (`running (unhealthy)`), `not deployed` for a registered app with no
live row, and `UNREGISTERED` for a live app with no `app.yaml` (listed, exit 1). An invalid `app.yaml` or malformed
live input prints an error, exits 1 and prints no table.

## Finding an app from an id

The hub id is random (`apps_<notifs_id>`), so a notification topic or a log line does not read as an app name. `make app-which
Q=<text>` answers "which app is this?" offline from `apps/*/app.yaml`. It accepts:

| Input | Example form |
|---|---|
| app name, or a previous name | `chores`, `oldname` |
| display name (case-insensitive) | `Chore Chart` |
| `notifs_id` stem, or full `app_id` | `a0b0c0d0e0`, `apps_a0b0c0d0e0` |
| ntfy topic | `<app_id>-<person_hash>-<channel>`, `<app_id>-broadcast` |
| hub destination name | `<app_id>_<suffix>` |
| heartbeat path | `/v1/heartbeats/<app_id>/<name>` |
| hostname label, or full host | `tasks`, `tasks.<domain>` |
| container name | `app-<name>` |
| database or role name | the name with `-` as `_` |

It prints one block per match (name, display name, `app_id`, hostname, previous names, `app.yaml` path) and exits 0 for
one match, 1 with `no app matches <text>` for none, 2 listing every match when ambiguous (for example two apps with the
same display name). Matching is an exact token match, never a substring (`foo` does not match `foo-bar`); a direct match
beats a derived one (topic, destination, heartbeat), so an `app_id` that is also the start of a longer id's destination
name resolves to its owner. A full host needs the form `<label>.<domain>` with at least two dots after the label's
own part (a public domain), and only the label is compared. `app-which` and `make app-ls` show the `app_id` of any app
that carries a `notifs_id`; the status page shows it only for an app with `notifs: true`. An invalid `app.yaml` prints the error and exits 1. The status page shows each notifs app's
display name and `app_id`; old names are not on the page, use this lookup for those.

## Secrets mounts

`app.yaml` has no mounts key, so the validator cannot check mounts. The rule is documented in
`platform/data/README.md` ("Secrets mount rule"): an app may mount only its own `<secrets-root>/<app>/` files, never
the secrets root or a parent, because the shared group 64323 makes this a hard isolation requirement. Enforcement
belongs in the deploy tooling that generates the compose file.

## Dropped on purpose

Per-app `db` and `redis` booleans and a per-app connection limit are not in the schema: nothing reads them yet,
and the connection limit is a platform-wide constant.
