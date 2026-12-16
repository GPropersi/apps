# Shared data stack

One Postgres and one Redis for every app, run as the Compose project `platform-data` on the `platform` network
(installed to `/opt/platform/data` by `install-data.sh`). Nothing is published: apps reach the services by their
Compose service names `postgres` and `redis`.

## Layout

| File | Role |
|---|---|
| `compose.yaml` | The two services, hardened like the ingress stack (pinned image and digest, `cap_drop: ALL`, `no-new-privileges`, read-only root, memory limit, no published ports). Fixed container names `platform-data-postgres` and `platform-data-redis` (one data stack per host, by design). |
| `pg_hba.conf` | Mounted read-only. One `local all postgres peer` line (used by `docker exec` as the postgres uid, so `new-db` and `verify` need no password) a first `host all postgres samenet reject` line (the superuser never logs in over the network), then `scram-sha-256` `host` lines on `samenet`. No `trust`. |
| `redis-entrypoint.sh` | Mounted read-only as the Redis entrypoint. Builds `users.acl` from the admin secret file at first start (atomic write), then execs `redis-server`. |
| `new-db.sh` | The `platform new-db <app>` helper, installed to `/opt/platform/data/new-db.sh` (`root:root 0755`) and run by the dispatcher as `deploy`. Gives one app its own Postgres role and database and its own Redis user, writing the credentials to the secret files below. See "Provisioning an app". |
| `rm-db.sh` | The admin-only app removal, installed to `/opt/platform/data/rm-db.sh` (`root:root 0755`) and run as root by `make host-app-rm`. Not reachable through `platform`. See "Removing an app". |
| `test_data_stack.sh`, `test_redis_entrypoint.sh`, `test_new_db.sh`, `test_rm_db.sh` | Offline tests (`make test`). |
| `test_data_live.sh` | Live checks against real containers; skips without docker. |

Data lives in the named volumes `platform-data-postgres` (mounted at `/var/lib/postgresql`, the data path of the
pinned major 18; majors up to 17 use `/var/lib/postgresql/data`) and `platform-data-redis` (`/data`), so later backup
steps can find them by name. `pg_dump` must match the pinned Postgres major.

## Secrets

Every secret is a mounted file; no password is in any container's environment or command line (Traefik can read every
container's environment, a known gap to be closed separately).

- Admin secrets are user-created, never written or printed by the installer: `/etc/platform/postgres-admin.password`
  and `/etc/platform/redis-admin.password`, `root:64322 0640`, a single line. The containers read them through
  `group_add: ["64322"]`.
- Redis cannot read a password from a file, so the entrypoint hashes the admin password (one trailing newline
  stripped) into `users.acl` with `user default off`, an `admin` user, and a `nopass` `health` user limited to `+ping`.
  The Redis healthcheck authenticates as `health` with the fixed non-secret placeholder `placeholder` (a nopass user
  accepts any password; without a password argument `redis-cli` would not send AUTH). That literal is the single
  exception to "no password in argv".
- Postgres tuning keeps `log_statement=none` and `log_min_error_statement=panic`, so a failing
  `CREATE ROLE ... PASSWORD` never writes its statement, and so the password, into the container log.

## Memory budget (4 GB host)

| Service | `mem_limit` | Main setting |
|---|---|---|
| postgres | 512m | `shared_buffers` 128MB, `max_connections` 60, `shm_size` 128m |
| redis | 192m | `maxmemory` 96mb (half the cap: the AOF rewrite buffer and copy-on-write pages are not counted by `maxmemory`) |

Postgres runs with `hash_mem_multiplier=1`. A heavy sort + hash-aggregate session costs about 15MB of private memory
with it (about twice that with the default 2), and 24 concurrent heavy sessions only fit the 512m cap with 1. The
per-role connection cap of 3 does not bound the sum over roles. `platform/data/test_data_live.sh` measures this (the
concurrent-session rounds and the Redis fill) against the real servers.

Redis memory is shared by all apps with no per-app quota. With `maxmemory-policy noeviction` (queued jobs must never
be evicted) a full Redis rejects every app's writes. This is not prevented, only monitored: `install-data.sh verify`
prints a WARN at about 80% of `maxmemory`. Redis isolation is key and command scoped, not resource scoped.

Host note: Redis wants `vm.overcommit_memory=1` for background saves under memory pressure. `install-data.sh install`
writes a sysctl drop-in file named `99-platform-redis` and sets the live value; `verify` WARNs when either is wrong.

## When to add PgBouncer

Add a connection pooler (PgBouncer) at 15 apps (15 or more), or when `pg_conns` reaches 70% of `max_connections`, whichever comes
first. The status page's Memory card shows the notice at the same trigger (page only, never an alert), so the
decision does not depend on anyone remembering this rule. Insertion is cheap: the `connection.env` host and port swap
(see "Connection contract") points every app at the pooler without touching an app. Apps must follow the client
rules before it goes in: no session `SET`, no advisory locks, no `LISTEN`/`NOTIFY`.

<!-- limits-doc: PgBouncerApps=15 PgBouncerConnPct=70 -->

## App Redis ACL

Each app gets a Redis user limited to its own keys (`~<app>:*`) with dangerous commands removed. `SCAN`,
`RANDOMKEY` and `DBSIZE` are denied to app users so the key names of other apps cannot be enumerated. An app whose
client library scans its own keyspace needs a per-app exception, added later.

## Job secrets

`platform new-db <app>` also writes `/var/lib/platform/job-secrets/<app>/jobs-secret` (40 characters `[A-Za-z0-9]`,
`0440`, never rotated). It lives in a separate root, `deploy:64324 2710` (setgid, made by `install-data.sh`, which
also requires the group 64324 to exist with no members), so the jobs runner can read every app's job secret through
group 64324 without being able to read any DB or Redis password (those stay in group 64323). The same rule as for
64323 applies: an app mounts only its own `/var/lib/platform/job-secrets/<app>/` directory, never the root or a parent
of it, and gets group 64324 through `group_add: ["64324"]`.

## Secrets directory layout and the notifs key

Per app, `/var/lib/platform/secrets/<app>/` (`2750`, group 64323, mounted read-only at `/run/platform/secrets`) holds:

| File | Written by | Content |
|---|---|---|
| `db-password`, `redis-password` | `platform new-db <app>` | 40 characters `[A-Za-z0-9]`, `0440`, never rotated |
| `notifs-key` | `platform notifs-key <app>` | the 4irl-notifs `dak_` key, `0440`, rotated by every key exchange |
| `notifs-access-client-id`, `notifs-access-client-secret` | `platform notifs-key <app>` | the Cloudflare Access service-token pair for the delivery API |
| `notifs-base-url` | `platform notifs-key <app>` | the delivery API base URL (`https://...`) |

`platform notifs-key <app>` reads 4 lines on stdin (key, access client id, access client secret, base URL) and runs
`/opt/platform/data/notifs-key.sh` (installed beside `new-db.sh` by `install-data.sh`). It refuses, writing nothing
and leaving any existing key set untouched, for: an unknown app or one that has never deployed (no registry entry in
`/var/lib/platform/registry/<app>/`), a registry `app.yaml` without `notifs: true`, a key that is not
`^dak_[A-Za-z0-9_-]{43}$`, a non-`https://` base URL, an empty client id or secret, a missing or symlinked
secrets directory, and stdin that is not exactly 4 lines within the timeout. It takes the same per-app lock as
`new-db`, deploy, restore and rm-db, writes every file to a temp file in the directory (umask 227) and renames them
into place with the key last, and prints only `sha256(key)`. The write behaviour is duplicated from `new-db.sh`'s
`write_secret`, not shared. The app-name check is the dispatcher's name pattern plus the registry entry requirement
(not the reserved-names list, which a registered app already passed). A refusal writes nothing; a failure during the
final rename phase names the failing file and may leave new credentials beside the old key, and the next successful
run converges. Logs: start and end with rc and duration per phase, never the key or the credentials.

### Platform key directory

The platform's own hub identity (`apps_platform`, shared by the status alerter, the jobs runner and the nightly backup)
has its own key set in `/var/lib/platform/notifs/` (owner deploy, group 64324, setgid `2750`; files `0640`, the same
four names as above), created by `install-data.sh` and mounted read-only as a directory into the platform senders
(never a single file: the installer replaces files by rename). `platform platform-notifs-key` (no arguments, the same 4
stdin lines) runs `/opt/platform/data/platform-notifs-key.sh`, which has the same shape checks, lock (`platform-notifs.lock`),
temp-file-then-rename writes with the key last and sha256-only output as `notifs-key.sh`, with no registry check, and
never touches `/var/lib/platform/secrets/<app>/`. `install` and `verify` always check the directory (owner, group, mode)
and check the four files only when present, so an empty directory is valid before the first exchange.

## Reserved key namespace

`<app>:jobs:*` is reserved for the jobs runner inside each app prefix (queue, processing, delayed and dead keys). The
runner's Redis user holds the pattern `~*:jobs:*`, which also reaches any `<app>:...:jobs:...` key, because `*` spans
colons and a glob cannot be narrower. Apps must not use that namespace for other data.

## Value size limit

The shared Redis runs with `--proto-max-bulk-len 1mb`: the server rejects any single value over 1 MB, for all apps and
clients. This bounds what the jobs runner can be made to read from an app's queue.

## Provisioning an app

`platform new-db <app>` (over the `deploy` identity) is idempotent, never rotates a password and prints only the
secret file paths. The Postgres role and database are the app name with `-` replaced by `_` (connection limit 3,
`CONNECT` revoked from `PUBLIC` on the database, `PUBLIC` also revoked on `postgres` and `template1`, `public`
schema revoked from `PUBLIC`); the Redis user is the app name with the key prefix `<app>:`. Per app it writes
`/var/lib/platform/secrets/<app>/db-password` and `redis-password` (40 characters `[A-Za-z0-9]`, `0440`, in a `2750`
directory; the group comes from the setgid secrets root, so no `chgrp` runs).

- A per-app `flock` serializes concurrent calls (a deploy also takes a host-wide claims lock file named
  `_hostname-claims` plus the lock suffix, in the same lock directory, pre-created root-owned 0666 by the data installer,
  so two deploys cannot both commit a clashing name or hostname; its wait is `DEPLOY_CLAIMS_LOCK_WAIT`). Both containers must be healthy before anything is written.
- A read-only preflight classifies both stores against both secret files. An object that exists while its secret
  file is missing exits 1 before any write (nothing is modified in either store): restore the file from a backup, or
  drop the role and database (or `ACL DELUSER` the Redis user) by hand if the app holds no data.
- A secret file whose object is missing is used as is: the object is created with that password.
- Every idempotent statement is re-applied on each run, so a drifted connection limit or Redis rule is repaired.
- Names are checked before any docker call: the app-name pattern, the installed `reserved-names.txt` (a missing list
  fails closed), and the Postgres identifier rule (no `pg_` prefix; not `postgres`, `template0`, `template1`, `public`).
- A name ending `-test` is refused unless the run carries `--test-instance` (`new-db.sh <app>-test --test-instance`). The
  flag is honoured only as root (the root-run test tooling), is refused with any name not ending `-test`, and can never
  come through the dispatcher, which forwards exactly one word. With it, the app's secrets and job-secrets dirs
  (created or already present) are chowned to `deploy` (user only, group kept) before any file is written, so `rm-db.sh`
  can remove them; files written by that run stay root-owned inside. A normal run changes no ownership.
- Each phase logs its start, end, rc and duration to stderr and to `logger -t platform`; error text is masked.

## Removing an app

Admin only, never from CI: `rm-db.sh` is installed to `/opt/platform/data/rm-db.sh` (`root:root 0755`) and has no
`platform` or `platform-login` arm, so a leaked CI credential cannot reach it. Remove `apps/<name>/` by PR first (so
nothing redeploys it), then run `make host-app-rm HOST=<alias> ARGS="<app> --confirm <app> [--stop]"` (over admin ssh with
`sudo -n`). Typing the name twice is the confirmation; a mismatch or a missing `--confirm` exits non-zero before any change.

- It takes the same per-app lock as `new-db` and `deploy`; a held lock exits 1.
- A container labelled `platform.app=<app>` (a leftover `app-<app>-old` counts) makes it refuse, unless `--stop` removes
  every labelled container first.
- Order: containers, the registry dir (the jobs runner stops scheduling), every Redis `<app>:*` key (admin `SCAN` plus
  `DEL`), `ACL DELUSER` and `ACL SAVE`, `DROP DATABASE ... WITH (FORCE)` then `DROP ROLE`, then `secrets/<app>`,
  `job-secrets/<app>`, the deploy state and the app's local images. The secrets go last, so `new-db`'s preflight never
  sees an object without its secret. Deletes under the deploy-owned directories run as `deploy`.
- Every step is idempotent: a re-run after a failure at any step completes, and `platform new-db <app>` then works. A final
  re-scan exits 1 naming anything that remains. Other apps are untouched (removing `foo` leaves `foo-bar` alone).
- R2 snapshots keep the data until the backup retention prunes them.

## Connection contract

A platform-wide, non-secret `connection.env` carries `PLATFORM_PG_HOST`, `PLATFORM_PG_PORT`, `PLATFORM_REDIS_HOST` and
`PLATFORM_REDIS_PORT`, so inserting PgBouncer at about 15 apps changes only the host and port. Its host values are the
service names `postgres` and `redis` on the `platform` network.

PgBouncer-safe client rules: no session `SET`, no advisory session locks, no `LISTEN`/`NOTIFY`, no named prepared
statements across transactions.

App environment names:

```
DB_HOST DB_PORT DB_NAME DB_USER DB_PASSWORD_FILE
REDIS_HOST REDIS_PORT REDIS_USER REDIS_PASSWORD_FILE REDIS_KEY_PREFIX
JOBS_SECRET_FILE
```

`JOBS_SECRET_FILE` is the path of the app's job secret (see "Job secrets"), used to check the bearer token on
`/_jobs/*`.

Secrets are files, never values. The per-app secrets directory is `/var/lib/platform/secrets/<app>` (files
`db-password` and `redis-password`), mounted read-only into the app container with `group_add: ["64323"]`.

**Secrets mount rule (hard isolation requirement).** Every per-app secrets directory shares group 64323, so a
container holding that group can read every app's credentials under any directory it mounts. An app may therefore
mount only its own `/var/lib/platform/secrets/<app>/` files, never the secrets root or any parent of it.
Enforcement is `platform/deploy/deploy.sh`, the deploy helper: it builds the one `docker run` argv from the validated app
name and `app.yaml` alone (no caller-supplied flag) and mounts only `/var/lib/platform/secrets/<app>` and
`/var/lib/platform/job-secrets/<app>`, read-only. `app.yaml` has no mounts key, so the registry validator cannot check it.
A stopped `app-<app>-old` keeps its `platform.app` label, so the app shows `exited` until the next deploy removes it.
