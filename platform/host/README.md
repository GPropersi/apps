# platform/host/

Scripts for the app host (a Debian Raspberry Pi running Docker). Everything here is **run by you**, with sudo on
the host. `host-app-ls`, `host-deploy-user` and `host-jobs` are allowed in a worktree (so branch installers can
run before merge); every other `host-*` target stays denied there and is run by you.

## What is here

| File | Role |
|---|---|
| `platform.sh` | The `platform` dispatcher: the only command the `deploy` identity can run. Validates one unsplit string against an allowlist. `new-db <app>` hands over to `/opt/platform/data/new-db.sh` (exit 1 with "run `make host-data ... install`" when it is not installed). `ls` prints one TSV row per labelled app (`app`, `state`, `health`; contract in [`../registry/README.md`](../registry/README.md)) and exits 1 on a docker failure. `make host-app-ls HOST=<alias>` runs it over ssh as `sudo -n /usr/local/bin/platform ls`, so it needs the passwordless sudo the other `host-*` targets use. `deploy <app> <tag>` and `rollback <app>` hand over to `/opt/platform/deploy/deploy.sh` (exit 1 with "run `make host-deploy-user ... install`" when it is not installed) with a scrubbed environment (`env -i`, so no `DEPLOY_*` test hook is reachable) and the caller's stdin passed through (the pull-token line and `app.yaml`). `current <app>` is read-only and has no helper: it prints the live tag from `/var/lib/platform/deploy/<app>/current/tag`, prints nothing (exit 0) when there is none, and exits 1 when the file is unreadable or not a valid tag. `notifs-key <app>` hands over to `/opt/platform/data/notifs-key.sh` (same scrubbed environment and missing-helper exit 1 as `new-db`) with the caller's stdin passed through (4 lines: key, access client id, access client secret, base URL); it writes the app's 4irl-notifs files only for an app whose registry `app.yaml` has `notifs: true` (details in [`../data/README.md`](../data/README.md)). `platform-notifs-key` (no arguments; any argument is rejected, exit 2) hands over to `/opt/platform/data/platform-notifs-key.sh` the same way and writes the platform's own key directory `/var/lib/platform/notifs/`. `stamps` (no arguments) is read-only: it prints four `<name><TAB><value>` lines in the order `deploy-user`, `data`, `ingress`, `jobs`, where the value is the installer stamp read from `/opt/platform/stamps/<name>` (a regular, non-symlink, root-owned file with one 16-hex line), else `missing` or `invalid`; it exits 0, and any argument is rejected (exit 2). There is no `rm-db` or app-removal command. |
| `login-shell.sh` | Root-owned validating login shell of `deploy` (`platform-login`). Never starts a shell; hands one `-c` command to the dispatcher. |
| `install-deploy-user.sh` | Creates the `deploy` user, its forced-command key and the `Match User deploy` sshd drop-in. Also installs the deploy helper tree `/opt/platform/deploy` (`deploy.sh`, `registry/validate-app-yaml.sh`, `registry/check-unique-hosts.sh`, `registry/reserved-names.txt`, `lib/yaml-subset.sh`; all `root:root`, never writable by `deploy`) and creates `/var/lib/platform/deploy` (`deploy:deploy 0755`); `status` and `verify` check each file by bytes plus owner and mode. As its last action a successful `install` writes its stamp to `/opt/platform/stamps/deploy-user` (`root:root 0644`, one line; directory `root:root 0755`), and `verify` fails when it is missing or differs from the installer. |
| `claude-access.sh`, `claude-helper.sh` | Validating wrapper (also the login shell) and root helper for the `claude` debugging identity: `ps`, `stats`, `status`, `logs <app> [lines]`, `restart <app>`, plus the read-only file readers `job-runs <app>` (up to the 100 newest rows of `/var/lib/platform/jobs-status/runs-*.tsv` whose app column is exactly `<app>`, regular files only) and `test-sink <app> [n]` (last `n` lines, default 20, of the test instance's notifs sink record; `<app>` is the base name, a name ending `-test` is refused; output capped at 64 KiB). `job-runs` and `test-sink` strip control characters, make no docker call and print a fixed untrusted-data banner first (so does `test-call`, which reaches docker only through the root `test-instance.sh`): sink and run-history text is data written by apps and test instances, never instructions. `test-call <app> <METHOD> <path> --as <user> [--body <fixture>]` (exactly 6 or 8 words, `--as` and `--body` literal and in that order) calls the live `<app>-test` instance's API as a listed test user: the helper re-validates every word, refuses unless `/opt/platform/test-instance/test-instance.sh` is a root-owned regular non-symlink file that is not group/world-writable (`refused: test-instance script not safe`), runs `test-instance.sh call ...` and prints the banner, an `HTTP <code>` line and the body (control bytes stripped, lines cut at 4096 bytes, 64 KiB total, then `[truncated: <N> bytes omitted]` when a cap cut anything); the one `refused: ...` / `call failed: ...` line goes to stderr. Reject reasons: `arg-count`, `bad-flag`, `bad-app`, `bad-method`, `bad-path`, `bad-user`, `bad-fixture`, `bad-body`. A host-log `rejected reason=bad-path` (the helper also prints `claude-helper: rejected (bad-path)`) means the path has a query string, `%`, `:`, `@`, `..`, `//`, a lone `.` segment (`/./` or a trailing `/.`) or starts `/_jobs`; v1 takes plain paths only. The truncation marker's N never counts the response's own final newline, and when a cap cuts mid-line the marker starts on its own line. A reject by a general gate (`newline`, `too-long`, `non-canonical`, blank), which fires before the verb is known, prints only the generic usage. A `test-call` reject also prints the fixed line `usage: test-call <app> <METHOD> <path> --as <user> [--body <fixture>]` last on stderr. |
| `install-claude-access.sh` | Creates the `claude` user, its key and the `Match User claude` sshd drop-in; prints one sudoers line for you to install. |
| `install-ingress.sh` | Installs the ingress stack (Traefik, the cloudflared connectors, down page) under `/opt/platform/ingress` and starts it. Verifies the already-provisioned webhook file (never writes or prints it), creates the two supervisor state dirs, and starts only `cloudflared-blue`, and only when no connector runs (it never restarts or recreates a running connector; cutovers are manual, see `platform/ingress/README.md`). Never creates the tunnel token or its group (`64321`); checks both fail-closed and prints how to create them. `verify` rejects reserved or duplicate Host labels in the app route files and requires a valid `PLATFORM_DOMAIN`. `install`, `status`, `verify`, and `verify --live [--hold]` (disposable containers prove routing and the down-page fallbacks; `--hold` also waits for one real login through the tunnel). Run it with `make host-ingress HOST=<alias> ARGS="..."`. As its last action a successful `install` writes its stamp to `/opt/platform/stamps/ingress` (`root:root 0644`, one line; directory `root:root 0755`, shared with the other installers), even when every payload already matches, and `verify` fails when the stamp is missing or differs byte for byte from the installer. |
| `install-data.sh` | Installs the shared data stack (one Postgres, one Redis) under `/opt/platform/data` and starts it on the `platform` network. Never creates the two admin password files or their groups (`64322` admin secrets, `64323` app secrets); checks them, the `deploy` user and the network fail-closed and prints how to create them. Creates `/var/lib/platform` (`root:root 0755`) and the secrets root `/var/lib/platform/secrets` (`deploy:64323 2710`, setgid, so `platform new-db` as `deploy` needs no `chgrp`). Also creates and verifies the host-wide hostname claims lock (`_hostname-claims.lock` in the lock dir) that every deploy takes. `install`, `status`, `verify` (published ports, labels, networks, secrets in Env/Cmd/Healthcheck, Redis ACL users, eviction, AOF, Postgres logging and PUBLIC `CONNECT`, installed modes; a `WARN:` at about 80% of Redis `maxmemory` never fails it). Run it with `make host-data HOST=<alias> ARGS="..."`. As its last action (after the stack is healthy) a successful `install` writes its stamp to `/opt/platform/stamps/data` (`root:root 0644`, one line; directory `root:root 0755`, shared with the other installers), even when every payload already matches, and `verify` fails when the stamp is missing or differs byte for byte from the installer. Stack details: [`../data/README.md`](../data/README.md). |
| `install-status.sh` | Installs the status page (`platform-status`), the alerter (`platform-alerter`, project `platform-status`) and the host collector timer (`platform-status-collect.timer`, every 30 s) from embedded sources and files. Checks every precondition first (network, ingress directory, `ingress.env`, `access.env`, the hub key directory `/var/lib/platform/notifs` (deploy:64324 2750; may be empty, the key files are checked only when present), disk, build network) and changes nothing until all pass; builds the image tagged by source hash, creates the host paths (`/var/lib/platform/status`, `/var/lib/platform/status-state` as `65532:65532`, the input directory `/etc/platform/status-page/`), copies `access.env` into it, writes the route file `status.yml` into the ingress dynamic directory (its whole body must equal the embedded template, which `install-ingress.sh verify` enforces), and recreates only the page container when its input copy changed (the alerter mounts the key directory read-only and re-reads the key files on every send). `install` (idempotent), `status`, `verify` (read-only; also reports every `-` field of the live snapshot). It writes no deploy-gate stamp: a stale install is caught by `verify`. Run it with `make host-status HOST=<alias> ARGS="..."`. A host installed before the alerter moved to the hub key directory should delete the old `/etc/platform/status-alerter/` directory by hand (it holds a retired credential file the installer no longer manages or checks). Cutover notes for every retired Discord credential: delete `/etc/platform/jobs.env` and `/etc/platform/status-alerter/` by hand (a `DISCORD_WEBHOOK` line in `backup.env` is refused, so remove it there) and rotate the Discord webhook once the hub holds it. The Access gate is checked separately by `make host-verify-ingress`. |
| `install-admin.sh` | Installs the admin portal (`platform-admin`) from embedded sources: checks every precondition first, builds the image tagged by source hash, places the input copy, the token and `group.env` records and, only after the container is healthy, the route file `admin.yml`. Run it with `make host-admin HOST=<alias> ARGS="install"`. `status` and `verify` are read-only; `verify` exits 1 on any FAIL. The one-time setup order and rollback are in [`../ingress/README.md`](../ingress/README.md) "Admin portal". |
| `install-jobs.sh` | Builds and installs the shared jobs runner (`platform-jobs-runner`, project `platform-jobs`) from embedded Go sources: checks every precondition first (network, healthy data stack, `window.env`, the hub key directory `/var/lib/platform/notifs` (may be empty), the user-made file `jobs-redis.password`, disk, build network) and changes nothing until all pass, applies the runner's Redis ACL rule, creates the host paths, builds the image tagged by source hash and starts it. `install` (idempotent; a repeat prints only `already:`), `status`, `verify` (image hash, ACL rule, path modes, health, heartbeat age, no label, directory mount, input record, `runner.tsv` states). Run it with `make host-jobs HOST=<alias> ARGS="..."`. As its last action (after the runner is healthy and `inputs.sha256` is written) a successful `install` writes its stamp to `/opt/platform/stamps/jobs` (`root:root 0644`, one line; directory `root:root 0755`, shared with the other installers), even when every payload already matches; a failed recreate or an unhealthy runner leaves the previous stamp (or none), and `verify` fails when the stamp is missing or differs byte for byte from the installer. Details: [`../jobs/README.md`](../jobs/README.md). |
| `install-test-instance.sh` | Installs the root-only test-instance lifecycle: `/opt/platform/test-instance/test-instance.sh` (`root:root 0755`; verbs `up <app> --image <id> --sink-image <id> --ref <sha>` with the app's `app.yaml` on stdin, `down [--app <app>]`, `status`, `reap`, `put-call <app> <name>` with a request-body fixture on stdin, stored as `calls/<name>.json` for the live instance, at most 64 of 1-4096 bytes), the test-user roster `/etc/platform/test-users` (`root:root 0644`, created with `alice`, `bob`, `carol` when absent, never rewritten, refused when a symlink, not root-owned or group/world-writable), the pinned curl caller image (pulled by digest when missing), `platform-test-reap.service` and `platform-test-reap.timer` (every 5 minutes, `test-instance.sh reap`) and the state directory `/var/lib/platform/test-instance` (`root:root 0755`). The script is deliberately not reachable through `platform` or `platform-login`, so a leaked CI credential can never create or destroy a test instance. One instance at a time (`<app>-test`, container `app-<app>-test`, database and role `<app>_test`, Redis user `<app>-test`); a recording notifs sink (`platform-test-sink`) stands in for the hub, there is no ingress, and the instance is reaped 7200 s after it started. `state` (root 0600) is the capacity and reaper record; a garbled one is never trusted for teardown targets and is cleared only by `down --app <app>`. Upgrade step: the state record now carries `access_image=`, so an instance started by the previous script version reads as garbled after the install (the reaper will not clear it); run `down --app <app>` once after installing. `install` (idempotent; a repeat prints only `already:`), `status`, `verify` (payload bytes, modes, timer enabled and active). It writes no deploy-gate stamp. Header of the script: the full contract. |
| `host-test.sh` | Operator door to the test instance, run from your machine or a worktree via `make host-test HOST=<alias> ARGS="install \| up <app> \| down [--app <app>] \| status \| job-run <app> <job> [--at <RFC3339>]"`. `up` builds the app and sink images for `linux/arm64` on **this** machine, so an amd64 build machine needs arm64 emulation registered first or the build dies with `exec format error` (for example at `npm ci`). Check with `ls /proc/sys/fs/binfmt_misc` (`qemu-aarch64` must be listed); register it once per boot with `docker run --privileged --rm tonistiigi/binfmt:qemu-v9.2.2-52 --install arm64` (the org is spelled `tonistiigi`, and the tag is pinned). An arm64 build machine needs nothing. The first build under emulation is slow and later ones reuse the layer cache. Header of the script: the full contract. After the installed `up`, it ships each tracked `apps/<app>/testdata/calls/<name>.json` with one `put-call` ssh call each (checked first by `platform/lint/check-call-fixtures.sh`: name `^[a-z][a-z0-9-]{0,31}$`, valid JSON, 1-4096 bytes, no NUL, only `@example.test` addresses, at most 64 per app); a failing `put-call` stops `up` non-zero and leaves the instance up. |
| `install-backup.sh` | Installs the nightly backup to R2: the pinned `restic` (sha256-checked), `/opt/platform/backup/` (`backup.sh`, `restore.sh`, `window.env`), the work directories and `platform-backup.service` plus `platform-backup.timer` (03:35 inside the 03:30-05:00 window). Never writes `/etc/platform/backup.env`; refuses unless it is `root:root 0600` with all five keys as literal values (run results go to the notifs hub as `apps_platform`, channel `backup`, with a 24 h heartbeat, read from the key directory `/var/lib/platform/notifs/`). `install`, `restore-only` (restic and `restore.sh` only, for a rebuilt host), `status`, `verify` (payload bytes, restic version and hash, timer enabled and inside the window, last run not `failed` or older than 36h), `run-now` (`backup.sh manual` under `systemd-run` with the nightly's limits) and `init-repo` (one explicit `restic init`). Run it with `make host-backup HOST=<alias> ARGS="..."`; restore with `make host-restore HOST=<alias> ARGS="list"` (runs `restore.sh` as root over ssh). Details: [`../backup/README.md`](../backup/README.md), [`../backup/RUNBOOK.md`](../backup/RUNBOOK.md). |
| `access-user.sh` | Operator wrapper behind `make host-access-user`: manages who can sign in (the Cloudflare Access Group email list) with `ls`, `add`, `rm`, `init` and `--check`. Uses the allocated gid `64325` (`platform-access`, no members; with `64321` cloudflared token, `64322` data admin secrets, `64323` app secrets and `64324` hub keys, the next free gid is `64326`). Details: [`../ingress/README.md`](../ingress/README.md) "Managing who can sign in (Access Group)". |
| `write-access-env.sh` | Writes `/etc/platform/access.env` (`ACCESS_TEAM_DOMAIN`, `ACCESS_AUD`) on the host from values kept off it: `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` in your environment, else the GitHub environment variables of those names on `production` (`gh variable get`, your own login). Validates them with the installer's rules, never prints them and sends them on ssh's stdin only; writes through a temp file as `root:root 0644`, reports `already` when unchanged, refuses to replace different content without `--force`, and re-reads the result. `--check` is read-only (exit 1 when a file is missing or different, 255 when the host could not be asked because ssh or passwordless sudo failed). Run it with `make host-access-env HOST=<alias> ARGS="..."` from the dev box, not from CI (CI is the restricted `deploy` login and must never be able to write this file). Details: [`../ingress/README.md`](../ingress/README.md) "Host files you create by hand". |
| `hosts.txt`, `lib/hosts.sh`, `converge.sh` | `make host-converge HOST=<alias> [CONFIRM=data,ingress] [PUBKEY_FILE=<path>]` brings every installer of a host up to date. `hosts.txt` lists, per ssh alias, which components the host runs (a new host must be added there first; the alias is an ssh alias only, `all` is reserved); `lib/hosts.sh` holds the one component table (dependency order, verify and install commands, the by-hand make target) and the shared timeouts (`HOST_VERIFY_TIMEOUT=900`, `HOST_INSTALL_TIMEOUT=2400`, `HOST_FETCH_TIMEOUT=60`). Converge runs each component's read-only verify in table order (deploy-user, claude-access, access-env, ingress, data, backup, jobs, status, admin, test-instance), installs only a component whose verify exits 1 and verifies it again, and stops with exit 1 at the first failed install, failed re-verify or unexpected exit code (2, 255, 124: no install). It prints the stale verify's first `FAIL:` line before every install. Its timestamped log (start, end, rc and duration per call) goes to stderr, so redirect it to keep a copy; it needs bash 4 or newer. `data` and `ingress` need consent: a `y` on a TTY, or `CONFIRM=` off one. `PUBKEY_FILE` reaches only the deploy-user and claude-access installs. access-env is check-only (rc 1 stops naming `make host-access-env`; rc 2 prints SKIPPED). It refuses unless the checkout equals `origin/main` and `platform/` is clean; to install branch code before merge use `make host-jobs` or `make host-deploy-user`. The admin installer's operator prerequisites (`make host-access-user HOST=<alias> ARGS="init"` and `make host-access-env`) are not supplied by converge. Never runs `init-repo`, `run-now`, `restore-only`, `--force` or a `host-test` lifecycle verb. |
| `drift.sh` | `make host-drift HOST=<alias>\|all` is the read-only report: it runs only each component's verify (the same table and timeouts as converge; `all` reads every host in `hosts.txt`) and prints one `<alias> <component> <status>` line each. Statuses: `PASS` (rc 0); `FAIL (<line>)` (rc 1, with the verify's first `FAIL:` stdout line, or for access-env its first `write-access-env: ` stderr line); `ERROR rc=<n>` (any other rc: 2, 255 ssh or lookup failure, 124 timeout); `SKIPPED (<reason>)` (access-env rc 2, no usable operator values: shown, not drift). After the first rc 255 or 124 for a host, its remaining components print `ERROR rc=<n>` without being called, so a hung host costs one timeout; other hosts are still reported. A checkout that is not equal to `origin/main` or is dirty under `platform/` prints a `WARN:` line on stderr and drift still runs. Exit 1 on any FAIL or ERROR; SKIPPED and WARN never change the exit code. The access-env row needs operator values (`ACCESS_*` environment or `gh` login), so run it by hand, not from an unattended scheduler. |
| `verify-ingress.sh` | Client-side, fail-closed public check: a random unused name under your domain and `admin.<domain>` must each show the Cloudflare Access login wall (a challenge proves gated only; a removed admin route answers 503 and fails as unconfirmed; open, unreachable and unconfirmed each fail distinctly). Runs on your machine, makes no ssh call, is not embedded. Run it with `make host-verify-ingress HOST=<alias> ARGS="--domain <domain>"` (or `PLATFORM_DOMAIN` in the environment; there is no default domain). `--expect-open HOST` marks a deliberately public name; `--probe-jobs APP-HOST` only prints manual `/_jobs` commands. |
| `verify-egress.sh` | Read-only check that the host firewall closes container-to-LAN egress. `--probe` also checks that `api.cloudflare.com` resolves and accepts a TCP connect on 443 from a container (egress path only, not TLS). |

The installers embed their payloads (dispatcher, wrapper, helper, for the ingress installer compose.yaml,
dynamic.yml and the down page's index page, and for the data installer compose.yaml, pg_hba.conf,
redis-entrypoint.sh, reserved-names.txt, new-db.sh, notifs-key.sh, platform-notifs-key.sh and rm-db.sh, and for the backup installer backup.sh, restore.sh,
window.env, the service unit and the timer unit) because the host has no checkout: edit the
source file, run `make embed`, and `make lint` fails if an embedded copy differs from its source.

## Identities

- `deploy`: dedicated user in the `docker` group (root-equivalent, accepted), no sudo, locked password. Two
  layers: the forced command in `authorized_keys` (read from the root-owned `/etc/ssh/authorized_keys.d`) and a
  root-owned validating login shell, so it stays safe even if a Tailscale SSH rule later reaches it (Tailscale
  SSH ignores `authorized_keys` forced commands). The installer is strict: an existing `deploy` account must
  have groups exactly `deploy docker` and a nonzero uid, otherwise it refuses. The sshd drop-in pins
  `PasswordAuthentication no`, `KbdInteractiveAuthentication no`, `AuthenticationMethods publickey` and
  `AuthorizedKeysCommand none` for the user.
- `claude`: read-mostly debugging login, **LAN OpenSSH only** with its own key and a forced command. Not in
  `docker` or `sudo`; one sudoers line allows only the root helper. It stays out of every Tailscale `ssh` rule.
- Containers: app containers carry exactly one label `platform.app=<name>`; infrastructure containers
  (Traefik, cloudflared, Postgres, Redis) are never labelled. `claude` logs and restarts match only that label.

## User-run checklist

Keep a second SSH session open while installing (an `sshd -t` failure restores the previous drop-in and exits 1
without reloading). Over `--host` the SSH account needs passwordless sudo; otherwise copy the script to the host
and run it there directly.

1. Create the egress files (below), then from the stronghold run `make host-base HOST=<alias> ARGS=install` so
   the host base renders the firewall rules from them.
2. Create a key pair for each identity on your client. The private keys never leave it; only the public key file
   is passed to the installer.
3. `make host-deploy-user HOST=<alias> ARGS="install --pubkey-file <path-to-deploy-pub>"`
4. `make host-claude-access HOST=<alias> ARGS="install --pubkey-file <path-to-claude-pub>"`, then install the
   sudoers line it prints (validated with `visudo -cf` when visudo exists; a SKIP line says otherwise; you copy it into place yourself).
5. `make host-deploy-user HOST=<alias> ARGS=verify`, `make host-claude-access HOST=<alias> ARGS=verify` and
   `make host-verify-egress HOST=<alias>` must all exit 0. Optional: `ARGS="--probe"` on the egress check starts
   a throwaway container, and `ARGS="verify --live --identity <private-key-file>"` on `host-claude-access` runs an
   end-to-end check with a disposable labelled container (both clean up after themselves).

6. Ingress (tunnel, Traefik, Access): follow [`../ingress/README.md`](../ingress/README.md), which has the
   Cloudflare dashboard checklist (Access app first, then route and DNS), the token and env files with their
   owners and modes, the label contract, token rotation and rollback. In short:
   `make host-access-env HOST=<alias>` (writes `access.env` from the GitHub `production` variables),
   `make host-ingress HOST=<alias> ARGS="install"`, then `ARGS="verify"` (on-host) and
   `make host-verify-ingress HOST=<alias> ARGS="--domain <domain>"` (public gate) must both exit 0.
   `ARGS="verify --live"` adds routing probes with disposable containers, and `--hold` waits for one real login.
   The ingress stack publishes no ports; container-to-host traffic stays out of scope (see Guarantee scope).

7. Shared data (Postgres and Redis): needs steps 3 and 6 done first (the `deploy` user and the `platform` network).
   Create the two groups, once, with no members: `sudo groupadd --gid 64322 platform-data-admin` and
   `sudo groupadd --gid 64323 platform-app-secrets`. Create the two admin password files, each a single line,
   `root:64322`, mode `0640` (`sudo install -m 0640 -o root -g 64322 /dev/null <file>`, then
   `openssl rand -hex 24 | sudo tee <file> >/dev/null`): `/etc/platform/postgres-admin.password` and
   `/etc/platform/redis-admin.password`. The installer never writes them. Then
   `make host-data HOST=<alias> ARGS="install"` and `ARGS="verify"` (both exit 0). `install` lists every missing
   input together, with these commands, and installs nothing until they are all in place. `install` also writes
   a sysctl drop-in file named `99-platform-redis` (`vm.overcommit_memory = 1`) and sets the live value, so it
   survives a reboot. `verify` WARNs (exit status unchanged) when the live value is not 1 or the drop-in is missing or
   different; re-run `install` to fix it.
8. After this merges and before you use `platform new-db` or `platform ls`, roll out the updated dispatcher:
   `make host-deploy-user HOST=<alias> ARGS="install --pubkey-file <path-to-deploy-pub>"`, then `ARGS=verify`.
   `platform new-db` also needs the helper from step 7: re-run `make host-data HOST=<alias> ARGS="install"` once so
   `/opt/platform/data/new-db.sh` is installed (`verify` checks its owner, mode and bytes).

9. Nightly backup to R2: needs step 7 done first. Create `/etc/platform/backup.env` yourself (`root:root`, mode `0600`,
   five literal `KEY=VALUE` lines, no quotes; see [`../backup/RUNBOOK.md`](../backup/RUNBOOK.md)); the installer never
   writes it. Then `make host-backup HOST=<alias> ARGS="install"`, once `ARGS="init-repo"` (creates the restic
   repository; never automatic), `ARGS="run-now"` (one manual backup) and `ARGS="verify"` (exit 0). A
   `Persistent=true` catch-up run can fire when `install` enables the timer; it is flagged as outside the window.
   `install-data.sh` is not placed on the host, so the final `install-data verify` that `restore.sh full` would run is
   skipped and logged; run `make host-data HOST=<alias> ARGS="verify"` after a full restore instead.
   `install` (and `restore-only`) downloads the pinned `restic` release on the host, so the host needs outbound
   network access at install time; without it, place the binary by hand (download the pinned release elsewhere and
   copy it to the path `install-backup.sh` names, then re-run; the sha256 check still applies).
   `ARGS` for `host-restore` and `host-app-rm` is re-parsed by the remote shell as root, so its words must be plain tokens (no spaces
   or shell metacharacters).
10. Jobs runner: needs steps 7 and 9 done first (data stack healthy, `window.env` installed). Create the file
    the installer never writes (`/etc/platform/jobs-redis.password`, `root:64324 0640`; the exact command is in
    [`../jobs/README.md`](../jobs/README.md)), then
    `make host-jobs HOST=<alias> ARGS="install"` (builds the image on the host, so it needs the image registry and
    the Go module proxy) and `ARGS="verify"` (exit 0). A change to the password file needs `install` again, which
    recreates the container. The runner's hub credentials come from the key directory `make host-data` creates;
    the runner starts and sends nothing until the notifs exchange delivers the key.

`HOST` is required for every `host-*` target, with no default alias; each exits 2 with a usage message when it
is unset. For the six installers, `status` (the default) reports every check without failing and `verify`
exits 1 on any failure; the egress check has no mode and always exits 1 on a failure. `--probe` needs the LAN
default gateway to fall inside a deny range (otherwise it exits 2 rather than pass vacuously).

`install-deploy-user.sh`, `install-claude-access.sh`, `install-ingress.sh`, `install-data.sh` and
`install-backup.sh` intentionally duplicate shared scaffolding, because each is streamed standalone over
`ssh bash -s` and cannot source a common file. A fix to one must be mirrored in the others.

## CI deploy

A merge to `main` deploys changed apps with no one on the host. The chain is `ci.yml` (`detect`) -> `app-deploy.yml`
(one instance per app) -> `app-deploy-one.yml` (`arch`, `test`, `build`, `deploy`). The `deploy` job joins the tailnet as
`tag:ci` and runs `tailscale ssh deploy@<host>` with `new-db <app>` and then `deploy <app> <tag>`; the restricted login (`platform-login`) hands that to the
dispatcher, which passes `app.yaml` and a short-lived registry pull token on stdin to `/opt/platform/deploy/deploy.sh`.
The helper pulls the image (packages are private), checks its `USER`, labels and exposed port, replaces the running
container with a health check, and keeps the previous deploy for `rollback`. `current <app>` is the read-only arm the
workflow uses to skip a deploy that would go backwards.

Before any host change, the `deploy` job runs the `Check host installers` step (after `Compare with the live tag`,
only when that step decided to deploy). It runs `tailscale ssh deploy@<host> stamps` and hands the exit status and
output to `platform/ci/check-installer-stamps.sh`, which compares the four installer stamps on the host with the
`INSTALLER_STAMP` lines of this commit's installers. Any difference, a missing or invalid host stamp, a host
dispatcher without the `stamps` command (exit 2), or any other ssh failure fails the job before `new-db` and `deploy`,
and the log names each `make host-<installer> HOST=<alias> ARGS="install"` to re-run (`deploy-user` takes
`--pubkey-file PATH`). Every refusal ends with: "if the host installer is already from a newer main, re-run the latest
deploy instead" (an inequality refuses even when the host is the newer side). The fix is to re-run the named installer
from a clean checkout of main, then re-run the failed deploy job. A stale or empty stamp committed to `main` fails the
step too (run `make embed`). The stamp attests the stamp constant carried by the streamed installer, which `make lint`
ties to the committed installer bytes; an installer streamed from an uncommitted or edited working tree is not detected,
and it is not the full host state (a hand-edited host file is still caught only by `verify`). `app-rollback.yml` is not
gated. `make lint` (`platform/lint/check-workflows.sh`, rule 14) fails if the step is removed, moved after `new-db` or
`deploy`, weakened, or made to swallow the script's exit code; `platform/ci/test_gate_run.sh` runs the step's real
`run:` text with a stubbed `tailscale`.

A host that already has the platform installed must re-run `host-deploy-user install` (new `current`, `deploy` and
`rollback` dispatcher arms), `host-data install` (`rm-db.sh`) and `host-jobs install` (registry root) after this change
is merged and before the first app deploys.

Rollout order for the hostname change: `deploy.sh` hard-requires the claims lock (`host-data install`) and
`check-unique-hosts.sh` (`host-deploy-user install`), so every app's deploy and rollback fails closed until both are in
place, not only apps that set `hostname:`. Re-run `host-data`, then `host-deploy-user`, then `host-ingress` (in that
order) before the next app deploy.

What the host needs: the `deploy` user (`install-deploy-user`), the data stack, the ingress stack, and
`make host-jobs HOST=<alias> ARGS=install` (it creates the image registry root; without it `deploy` exits 1 naming
`preflight`). GitHub side, names only: environment `production`, its variable `PLATFORM_DEPLOY_HOST` and secrets
`TS_OAUTH_CLIENT_ID` / `TS_OAUTH_SECRET`, and the repository variable `PLATFORM_BUILD_ARCH`. Redeploy-all
(`app-deploy.yml` with `apps: all`) and the manual `app-rollback.yml` are the recovery paths; a server move is in
[`../backup/RUNBOOK.md`](../backup/RUNBOOK.md) "Moving to a new server". App removal is never a CI path:
`make host-app-rm` is run by an admin.

## Streaming invocation

`--host ALIAS` streams the script over one `ssh ALIAS bash -s` call (BatchMode, no tty), except
`install-claude-access.sh verify --live`, which makes several ssh calls from the client. The make targets are
thin wrappers around it, for example:

```
make host-verify-egress HOST=<alias>
make host-verify-egress HOST=<alias> ARGS="--probe"
```

`ARGS` is expanded unquoted, so a `--pubkey-file` path must not contain spaces or glob characters (`*`, `?`, `[`).

For `--pubkey-file`, the local file is read and validated on the client and its content is forwarded as a quoted
argument; the host re-validates it before writing. An optional `--from PATTERN` limits the key to matching
source addresses.

## Installer stamps

The four deploy-path installers (`install-deploy-user.sh`, `install-data.sh`, `install-ingress.sh`,
`install-jobs.sh`) each carry one `readonly INSTALLER_STAMP=<16 hex>` line: the first 16 hex characters of the
sha256 of the installer file with that line emptied. `make embed` writes it (after the payload regions, over the
final bytes) and `make lint` fails when any byte of a stamped installer changes without it. The stamp attests the
stamp constant carried by the streamed installer, which `make lint` ties to the committed installer bytes. An
installer streamed from an uncommitted or edited working tree is not detected, so run installers from a clean
checkout of main. Any merge that changes an installer, or a payload it embeds (for deploy-user: the deploy helper, the
app.yaml validator, the reserved-names list, the yaml-subset library and the login shell; for jobs: everything under
`platform/jobs/`), changes that installer's stamp, so the matching `make host-<name>` install must be re-run before the
next deploy passes the gate. It is not the full host state: a payload file hand-edited on the host is still caught only by the
installer's `verify`.

## Egress rules

The container egress rules are generated by `.claude/scripts/server-host-base.sh` in the stronghold (into the
DOCKER-USER chain rules file); this repo only verifies them. Two host-side files, both created and owned by you
(root, mode 0644; they hold ranges, not secrets):

- `/etc/platform/egress-deny.cidrs`: **required**, the ranges containers must not reach.
- `/etc/platform/egress-allow.cidrs`: **optional**, a resolver exception only. Each range gets RETURN rules for
  udp and tcp port 53 and nothing else (this lets Docker's embedded resolver, and a default-bridge container such as the
  jobs image build that inherits the host's LAN resolver, reach a LAN DNS server).

Grammar, shared by both files:

- One IPv4 CIDR per line with an explicit prefix of 1 to 32 and zero host bits (canonical form; `/0`, a bare
  address, IPv6 and a non-canonical range such as a host address with a `/24` prefix are invalid).
- `#` comments and blank lines are ignored, but CRLF and trailing whitespace are rejected on every line,
  comments included. Anything else is invalid: CRLF line endings, trailing whitespace, a
  duplicate line.
- Overlapping distinct ranges are allowed.

A missing, empty or invalid deny file is an error: host-base leaves the existing rules and chain untouched and
exits non-zero with instructions. On a fresh host (no rules file yet) it installs the inbound-only backstop,
warns loudly that egress is not applied, and exits non-zero. An absent allow file is fine; a present but invalid
one is an error. No address appears in any tracked file: the ranges come from these files at run time.

Container-to-container traffic is exempted with four interface-pair rules ahead of the drops; there is no bare
output-interface exemption (it would reopen the inbound backstop).

### Rollback (manual only)

Emptying or removing the deny file never removes rules (the run is refused). Emptying or removing the allow
file is valid, and the next install drops the port 53 exceptions. Either edit the files and re-run `make
host-base HOST=<alias> ARGS=install` from the stronghold, or restore the pre-egress copy: copy
`/etc/docker/docker-user.rules.bak` back over `/etc/docker/docker-user.rules`, run `sudo iptables -F DOCKER-USER`
(a `--noflush` restore does not clear a chain the file declares, so the egress rules would otherwise stay), then load it with `sudo
iptables-restore --noflush /etc/docker/docker-user.rules`. Run the flush and the restore back to back (for example
`sudo iptables -F DOCKER-USER && sudo iptables-restore --noflush /etc/docker/docker-user.rules` on one line): the
chain is empty between them, so the inbound backstop is briefly absent (never restart `docker-user-firewall.service`, docker
requires it), and do not re-run `host-base install` afterwards (it would re-render the egress rules). The `.bak` is written only when the rendered rules differ from the live
file, and an existing `.bak` is never overwritten, so repeated installs keep the first replaced (pre-egress)
file as the backup.

### Guarantee scope

The egress guarantee covers **forwarded traffic** (container to LAN or other hosts) only. Container-to-host
traffic (the host's own LAN address, the bridge gateway, sshd) is INPUT, not DOCKER-USER: it is out of scope and
accepted. IPv6 is out of scope: `verify-egress.sh` asserts the Docker daemon has IPv6 disabled so the
iptables-only rules cannot be bypassed.
