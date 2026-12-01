# platform/backup

Nightly backup of the shared data layer (Postgres, Redis, the secrets and job-secrets roots, the two admin password files and the runner password file when present) to a
restic repository in a Cloudflare R2 bucket. `backup.sh` runs as root from a systemd oneshot on the app host (or by
hand: `backup.sh nightly|manual`). Tracked in issue #13.

What is here:

- **`backup.sh`**: the run framework (logging, notifs hub notice and heartbeat, last-run state file, backup window, total deadline) and
  the phases, in order: `env`, `lock`, `preflight`, `pg-list`, `pg-globals`, `pg-db:<db>` (one dump per database),
  `redis` (BGSAVE and copy), `app-volumes` (every volume labelled `platform.app` named `app_<app>_<name>` with a matching
  label: its host mountpoint joins the restic paths, even when `app.yaml` no longer declares it; a listing failure or an
  inspect failure fails the run, a volume removed in between is skipped and logged), `restic-backup`, `restic-forget`,
  `restic-check`, `volumes` (warn-only inventory of Docker volumes nothing backs up).
- **Snapshots**: one restic snapshot per run, host `platform`, tags `platform` and the run mode (`nightly` or
  `manual`), holding the Postgres dumps and globals, the Redis files, the secrets and job-secrets roots, the runner password file (when present), the two admin password
  files, and the files of every app volume (copied live, so an app that needs a consistent snapshot keeps that data in
  Postgres) with a `staging/volumes.tsv` manifest. Retention: `forget --prune` keeps 7 daily, 4 weekly and 6 monthly snapshots; it is skipped (and the run
  fails, naming the reason) unless the repository lists the snapshot just created and at least one more than before.
- **`restore.sh`**: run as root, modes `list`, `app APP --into DB`, `secrets APP`, `volume APP NAME --into DIR`, `host-files` and
  `full --confirm-destroy`; steps and refusals are in [`RUNBOOK.md`](RUNBOOK.md).
- **Units**: `platform-backup.service` (oneshot) and `platform-backup.timer`, firing at 03:35 inside the window. `window.env` holds the window.
- **Installer**: `../host/install-backup.sh` (`make host-backup`), which embeds all of the above.
- **Tests**: `test_backup.sh` and `test_restore.sh` (offline, stubs for `restic`, `docker` and `curl`) and
  `test_backup_live.sh` (with `test_backup_live_skip.sh`), the live restic and R2 round trip, which skips without
  its credentials.

## Credentials: `/etc/platform/backup.env`

Written by hand on the host, root-owned, mode 0600 (never by the installer, never committed). Literal `KEY=VALUE`
lines, all five required, no quotes:

```
RESTIC_REPOSITORY=s3:https://<account-id>.<r2-endpoint-host>/<bucket>
RESTIC_PASSWORD=<restic repository password>
AWS_ACCESS_KEY_ID=<r2 access key id>
AWS_SECRET_ACCESS_KEY=<r2 secret access key>
AWS_DEFAULT_REGION=auto
```

The reader never `source`s the file. Each line splits at the first `=`; the value is everything after it (no quote,
backslash, whitespace or comment processing). Blank lines and lines starting with `#` are skipped. A symlink, a file
not owned by `0:0` or not mode 0600, a CR, a line without `=`, an unknown or duplicate key or a value that starts with
a quote is refused with exit 2; a leftover line for the retired webhook key is refused too, with a "remove this key"
message (alerts no longer use `backup.env`). A missing key exits 2 and the message names every missing key. Neither the
hub message nor the heartbeat is sent for an `env` failure. Secret values are replaced with `***` in every log line,
error text and hub message.

## Hub notice and heartbeat

The run result goes to the notifs hub as the platform identity `apps_platform` (channel `backup`), using the four key
files `platform-notifs-key.sh` writes to `/var/lib/platform/notifs/` (`notifs-key`, `notifs-access-client-id`,
`notifs-access-client-secret`, `notifs-base-url`). They are read at send time, so a rotated key needs no restart, and
root re-validates them (same regexes as the helper, regular non-symlink files) before building the `0600` curl `-K`
config that carries the URL and credentials, never argv. Missing or invalid files log `notify: no hub key, nothing
sent`; there is no direct fallback. The message is `POST /v1/messages` with idempotency key
`backup:<run start epoch>:<ok|failed>`; its body is masked, control characters other than LF replaced, invalid UTF-8
replaced by `?` and cut to 4000 bytes at a rune boundary.

A run that held the lock also pings the heartbeat (`POST /v1/heartbeats/apps_platform/backup`, or `.../backup/fail`
for a failed run), in every mode including `manual`. A run that did not get the lock (lock held, lock file unopenable, a
signal before the lock) sends the failure message but no ping, so a stuck lock shows up as a missed ping. Both calls log
the HTTP status (`notify: hub POST ok http=202`, or `failed http=N` plus `rc=N` for transport failures; a 302 from
Access counts as failed) and never change the exit code or `last-run.tsv`. Test override:
`PLATFORM_BACKUP_NOTIFS_DIR` (with `PLATFORM_BACKUP_TESTING=1`).

Accepted residual risk: `hub_read_file` checks that a key file is a regular non-symlink file and then reads it, so a
symlink swapped in between the check and the read (a race) is not closed. The key directory is deploy-owned while
`backup.sh` reads as root, but every value must still pass the same `CRED_RE`/`KEY_RE` checks, and deploy already
controls the base URL file, so the exposure is small and accepted.

Test overrides (`PLATFORM_BACKUP_*` and `PLATFORM_RESTORE_*`, each defaults to the production path) are documented in
the header of `backup.sh` and are honoured only with `PLATFORM_BACKUP_TESTING=1`; without it they are ignored and
named in a warning. A non-production backup root must hold a `.platform-backup-root` file before `staging/` is wiped.

## `last-run.tsv` (for the status page)

`/var/lib/platform/backup-status/last-run.tsv` (dir root 0755, file 0644), one line, written atomically (temp file
then `mv`) from the exit trap so a crash still records a failure:

```
start_utc<TAB>end_utc<TAB>result<TAB>snapshot<TAB>failed_phase
```

`result` is `ok` or `failed`; `snapshot` and `failed_phase` are `-` when empty; times are ISO-8601 `Z`;
`failed_phase` is a phase label (including `env` and `lock`).

## `window.env` (for the jobs runner)

`BACKUP_WINDOW_START`, `BACKUP_WINDOW_END` and `BACKUP_WINDOW_TZ`, shell-sourceable, no other keys, installed as
`/opt/platform/backup/window.env`. The window is `[START, END)` local time in the given zone. A `nightly` run that
starts outside it, or starts inside and ends after `END`, still succeeds and adds a warning to its hub message
(`started outside backup window`, `overran backup window`); a `manual` run adds neither. A `Persistent=true` catch-up
run can start at any hour, so anything that reads the window must tolerate that.

The jobs runner (`platform/jobs/`) is the second consumer. It mounts the directory `/opt/platform/backup` read-only
and re-reads `window.env` by name on every window decision, because `install-backup.sh` replaces the file by temp
file plus rename (a new inode; a single-file bind mount would go stale). The runner skips scheduled runs inside the
window and holds queued items until it ends.

Timezone change: `BACKUP_WINDOW_TZ` and the timer's `OnCalendar` zone moved from US Central time to
`America/Los_Angeles`. On a host that already has the backup installed, the next `host-backup install` therefore moves
the nightly run two hours earlier in absolute time (a one-time shift; the local-time window itself is unchanged).

## Run rules

- One run at a time: `flock -n` on `/run/platform-backup.lock` (the `lock` phase); a held lock fails the run with
  `failed_phase=lock`.
- Total deadline 4200s from start, checked before each phase; every phase timeout is clamped to the time left. The
  `notify` and `heartbeat` calls (30s each) and the state write are exempt, so a late failure is still reported.
- Logs go to journald and to `/var/log/platform-backup/<YYYY-MM-DD>.log` (30 days, at least 30 files kept).
