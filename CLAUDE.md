# CLAUDE.md — apps

Public monorepo for the self-hosted app platform: `platform/` (host and platform scripts), `apps/<name>/`
(one directory per app), `templates/` (app starting points), `.github/workflows/` (CI, build and deploy).
Design and phases live in the stronghold: `~/code/plans/stronghold/open/app-hosting-platform/`.

## Public repo rules (read before every commit)

- **Public repo: no secrets, tokens, keys, personal data, IP addresses, tailnet names or ssh-scheme URLs, ever.**
  Credentials live in host-side files and repo secrets. `make lint` enforces this; fix the leak, do not
  allowlist it, unless the value is genuinely public.
- Workflows never use `pull_request_target`; deploy jobs run only on `push` or `workflow_dispatch` from `main`: every job
  with `environment:` carries a job-level `if:` testing `github.ref == 'refs/heads/main'` (never
  `event_name == 'pull_request'`, no `||`), so it never runs for fork PRs; `make lint` enforces it, with 40-hex action pins.
- Deploy configuration (names only; values live in GitHub settings and never in this repo): environment `production`
  (deployment branches: `main` only, no required reviewer); its variable `PLATFORM_DEPLOY_HOST`; the repository variable
  `PLATFORM_BUILD_ARCH`; the environment secrets `TS_OAUTH_CLIENT_ID` and `TS_OAUTH_SECRET` (the Tailscale identity
  `tag:ci`, which reaches the host only as the restricted `deploy` login). Only the `deploy` and `rollback` jobs and the notifs-exchange `exchange` job see them.
- Notifs exchange (names only): `notifs-exchange.yml` is manual-only (`workflow_dispatch`) and the one file besides the
  deploy chain allowed an `environment:` (it uses `production`); it reads the repository variable `NOTIFS_DELIVERY_URL`
  and the secrets `NOTIFS_ACCESS_CLIENT_ID` / `NOTIFS_ACCESS_CLIENT_SECRET`. `make lint` enforces the exception.
  Inputs: `app` (empty for every notifs app, or `platform` for the platform's own `apps_platform` identity, whose key is
  installed through the dispatcher verb `platform-notifs-key`, no arguments), `dry-run`, and `platform-apply` (platform
  target only: apply `platform/notifs/manifest.json`; false prints the plan). Dispatcher verbs: `deploy`, `rollback`,
  `current`, `new-db`, `notifs-key <app>`, `platform-notifs-key`, `ls`, `stamps`.
- Deploy rules: a merge to `main` tests only the changed app (`make test-app APP=<app>`), builds it, and deploys it with
  health-checked replacement, but only after the push's `ci` job (lint and every test shard) passed, so a red main
  never deploys. After a flaky red, re-run the failed jobs on the push run: that reruns the shard and then the skipped
  deploy. The manual `app-deploy.yml` dispatch skips this gate. GHCR packages stay private: the
  deploy job hands the host its own short-lived `GITHUB_TOKEN` on stdin. A deploy never goes backwards, rollback is the
  manual `app-rollback.yml`, and app removal is admin-only (`make host-app-rm`), never a CI path. Moving servers:
  `platform/backup/RUNBOOK.md` "Moving to a new server".
- Every change reaches `main` through a PR with the `ci` check green; reviewer `GPropersi`.
- Layout, test instance: `platform/host/test-instance.sh` is the root-only host lifecycle of the one throwaway `<app>-test`
  instance (`up`, `down`, `status`, `reap`, `put-call`), placed by `platform/host/install-test-instance.sh` with a 5-minute reaper timer
  (`platform-test-reap.{service,timer}`); the recording notifs sink image lives in `platform/testinstance/sink/`. It is never
  reachable through `platform` or `platform-login`. Contract: the script's header and `platform/host/README.md`.
  The `claude` identity's one acting verb on it is `test-call <app> <METHOD> <path> --as <user> [--body <fixture>]`
  (`claude-access.sh` wrapper, `claude-helper.sh` root helper, then `test-instance.sh call`).
- Using the test instance for a live check (the workflow, in order):
  1. `make host-test HOST=<alias> ARGS="up <app>"` builds and starts `<app>-test` and ships every tracked
     `apps/<app>/testdata/calls/*.json` fixture; it is reaped after 7200 s, one instance at a time.
  2. As the `claude` identity (its own private key, `ssh -i <claude-key> claude@<host>`): `test-call <app> <METHOD> <path>
     --as <user> [--body <fixture>]` (users are the roster in `/etc/platform/test-users`, `alice bob carol` by default),
     then read `test-sink <app>`, `job-runs <app>-test` and `logs <app>-test`. A refusal exits 1 with one `refused: ...` line.
  3. Run a job as if at another time with `make host-test HOST=<alias> ARGS="job-run <app> <job> --at <RFC3339>"`; the
     output only says `queued:`, so confirm it ran in `job-runs`.
  4. `make host-test HOST=<alias> ARGS="down"`, then confirm `test-call` says `no live test instance`.
  After changing `claude-access`, `make host-claude-access HOST=<alias> ARGS=verify` can fail on the sudoers fragment, which only a
  human with sudo can install. The app images are distroless, so read an instance's env with `docker inspect`, not
  `docker exec ... printenv`.
- Pin every dependency, image and action to an exact version (actions to a full commit SHA).
- Tests never assert directly on DOM nodes or node lists (fake or real): a failing `assert.deepEqual` prints the whole
  cyclic parent/document graph (~10 GB) and OOM-kills the host. Compare short strings, lengths or `a === b`
  (`assert.ok`). Node tests run capped: `test_web.sh` passes `--memory`, ad hoc runs use `capped.sh`.
- Tool pins: shellcheck is pinned in `platform/lint/SHELLCHECK_VERSION`. Go is forced by
  `GOTOOLCHAIN=go<GO_VERSION>` from `platform/jobs/GO_VERSION` (exported by `check-go.sh`, `test_go.sh` and
  every script that runs go), so there is no machine-wide Go pin to maintain and the shared system Go is never
  modified. The `go.mod` `toolchain` line must equal it (`make lint` checks); the `go` line is the language
  version `1.26` because Go drops a `toolchain` line that equals the `go` line. Bump `GO_VERSION`, the
  `toolchain` line and the Dockerfile builder digest together.

## Claude Config

<!-- Consumed by central generic skills. Stable keys — do not rename. -->

- **Repo slug:** `GPropersi/apps`
- **Default branch:** `main`
- **Plans store (central):** `~/code/plans/apps/{open,completed,research}/<topic>/`
- **Plans bucket:** `apps`
- **Push gate:** (suites a push must pass; first matching row wins per changed path, all matched suites run sequentially; an app adds no row, its `apps/<name>/test_*.sh` runs under the catch-all)
  | Paths (space-separated globs)               | Command                                             |
  | ------------------------------------------- | --------------------------------------------------- |
  | `README.md **/README.md docs/** .claude/**` | na docs and skill text only, no code or build input |
  | `**`                                        | `make lint && make test-changed`                    |
- **Bot identity:** `gpropersi-claude[bot]` `141576524+gpropersi-claude[bot]@users.noreply.github.com`
- **Bot push script:** `~/code/.claude/scripts/gh-app-push.sh` (central, repo-agnostic; derives the repo from `origin`, pushes as the shared bot)
- **Token generator:** `~/code/.claude/scripts/generate-gh-token.sh` (tracked in the stronghold; the shared `gpropersi-claude` App, installation resolved from the repo owner)
- **Container runtime:** docker
- **App URL (Playwright MCP):** n/a
- **Test login:** n/a
- **Commands:**
  | Purpose | Command |
  |---|---|
  | Help | `make help` |
  | Lint (public-repo hygiene + embed drift + app.yaml registry validation + call-fixture and acceptance-manifest contracts + per-app contract + shellcheck) | `make lint` |
  | Tests (every `platform/**/test_*.sh`, `apps/<name>/test_*.sh` and `templates/<name>/test_*.sh`; knobs `TEST_JOBS`, `TEST_DOCKER_JOBS`, `TEST_VERBOSE`, `TEST_FILE_TIMEOUT`, `TEST_SHARD=<i>/<n>` (run only shard i, as CI's four `test` jobs do: `platform/test/shard.sh` places the Docker-class cache groups first, balanced by their own seconds, then packs the rest by per-file seconds: in CI a moving average of main runs' timings (30% newest run, 70% previous) kept in the Actions cache, otherwise the cold-cache fallback `platform/test/weights.txt`, refreshed rarely with `shard.sh --weights-from <log>`; renaming or deleting a test file still means removing its line from `weights.txt`, since `test_shard.sh` fails on a stale path; `TEST_SHARD_WEIGHTS=<file>` splits by that file instead, read only when `TEST_SHARD` is set); `TEST_JOBS` and `TEST_DOCKER_JOBS` default to `auto`: sized from CPUs and memory, a hostq job takes `nproc / HOSTQ_SLOTS` CPUs (`HOSTQ_SLOTS` defaults to 2, mirroring hostq's configured slot count; update the default in `platform/test/run.sh` if hostq's changes), new files are held while memory is low, and the first output line names the decision) | `make test` |
  | Tests the change since `BASE` needs, per `platform/test/areas.map` (default `BASE=origin/main`; same `TEST_*` knobs as `make test`; a `.github/**`-only change runs just the lint and ci tests, and the selected files' images, Go toolchain and Go modules (retried) are prewarmed once before the run) | `make test-changed` |
  | One app's tests | `make test-app APP=<name>` |
  | Dev only (never CI, not part of `test` or `lint`): run an app's local acceptance scenarios and mutation controls against a real notifications hub built from the pinned sibling `4irl-notifs` commit; needs docker, node and that clone; runs from a worktree. Run it memory-capped (the orchestrator caps every container itself; cap the driver with the operator's own wrapper) with output redirected to a file; `platform/accept/README.md` | `make accept APP=<name> [SCENARIO=<name>] [TRIVIAL=1]` |
  | Regenerate embedded installer payloads | `make embed` |
  | List registered apps with display name and hub `app_id` (registry only, offline) | `make app-ls` |
  | Find the app behind an id, ntfy topic, name, old name, display name, hostname, container or database name, offline (exit 0 one match, 1 none, 2 ambiguous) | `make app-which Q=<text>` |
  | Scaffold a new app from a template, offline: no network, ssh or `platform new-db`; refusals leave `apps/` unchanged | `make app-new NAME=<name> PURPOSE="<one line>" [TEMPLATE=go-react\|go-htmx\|fastapi-react\|flask\|node-hono] [OWNER=gpropersi] [DISPLAY_NAME="<text>"]` (also generates the permanent `notifs_id`) |
  | Change only an app's public hostname, offline: no network, ssh or host call; refusals leave `apps/` unchanged; prints the post-merge notes | `make app-rehost APP=<name> HOSTNAME=<label>` |
  | Rename an app in the repo (folder, name, code and web names; old name goes to `previous_names`; `notifs_id` kept) and print the ordered live-server checklist, offline: no network, ssh, docker or host call; refusals leave `apps/` unchanged | `make app-rename OLD=<name> NEW=<name> [HOSTNAME=<label>] [DISPLAY_NAME="<text>"]` |
  | Regenerate sqlc Go code with the pinned generator image (`TEMPLATE=<name>` or `APP=<name>`, exactly one; needs docker) | `make app-sqlc TEMPLATE=go-react` |
  | Regenerate templ Go code (`*_templ.go`) with the generator pinned in `go.mod` (`TEMPLATE=<name>` or `APP=<name>`, exactly one; runs `go tool templ` under the forced Go toolchain, no docker) | `make app-templ TEMPLATE=go-htmx` |
  | Regenerate `uv.lock` with `uv lock` (Python templates) or both `package-lock.json` files (node-hono) with the pinned uv, Python and Node images (`TEMPLATE=<name>` or `APP=<name>`, exactly one; needs docker and network) | `make app-lock TEMPLATE=fastapi-react` |
  | Live host: registered apps plus live state; needs the passwordless sudo the other `host-*` targets use (you run it; `HOST` required) | `make host-app-ls HOST=<alias>` |
  | Live host: deploy identity installer (you run it; also runnable from a worktree to install branch code before merge; `HOST` required) | `make host-deploy-user HOST=<alias> ARGS="install --pubkey-file PATH"` |
  | Live host: claude identity installer (you run it; `HOST` required) | `make host-claude-access HOST=<alias> ARGS="install --pubkey-file PATH"` |
  | Live host: ingress stack installer (you run it; `HOST` required) | `make host-ingress HOST=<alias> ARGS="install"` |
  | Live host: write `/etc/platform/access.env` from `ACCESS_TEAM_DOMAIN` / `ACCESS_AUD` in the environment, else the GitHub `production` environment variables, and `/etc/platform/admin-access.env` too when `ACCESS_ADMIN_AUD` has a source (a different aud under the same key `ACCESS_AUD`; absent: skipped with a notice); idempotent, `--force` to replace different values, `--check` is read-only (exit 255 when the host could not be asked, 1 when missing or different) (you run it; `HOST` required) | `make host-access-env HOST=<alias> ARGS="--check"` |
  | Live host: list/add/remove Cloudflare Access group members, init the state dir or --check host files; builds locally with docker, runs on your TTY (you run it; `HOST` required) | `make host-access-user HOST=<alias> ARGS="ls"` |
  | Live host: shared Postgres and Redis installer (you run it; `HOST` required) | `make host-data HOST=<alias> ARGS="install"` |
  | Live host: jobs runner installer (you run it; also runnable from a worktree to install branch code before merge; `HOST` required) | `make host-jobs HOST=<alias> ARGS="install"` |
  | Live host: bring every installer of the host up to date in dependency order (components per host from `platform/host/hosts.txt`; add a new host there first). Runs each read-only verify, reinstalls only stale components (rc 1), stops at the first failure or unexpected rc, and refuses unless the checkout equals `origin/main` and is clean under `platform/`. Off a TTY `data` and `ingress` need `CONFIRM=`; `PUBKEY_FILE` reaches only the deploy-user and claude-access installs; access-env is check-only. Not for a worktree (you run it; `HOST` required) | `make host-converge HOST=<alias> [CONFIRM=data,ingress] [PUBKEY_FILE=<path>]` |
  | Live host: read-only drift report, one `<alias> <component> PASS\|FAIL\|ERROR rc=<n>\|SKIPPED` line per installer component, for one host or `all` hosts in `platform/host/hosts.txt`; runs only each verify, warns (never refuses) on a checkout that is not `origin/main` or is dirty, exits 1 on any FAIL or ERROR; needs operator `gh` access for the access-env row. Not for a worktree (you run it; `HOST` required) | `make host-drift HOST=<alias>\|all` |
  | Live host: throwaway test instance of one app (`up` builds the checkout here, ships it and starts `<app>-test`; `job-run` queues a job, optionally as if at `--at`); runnable from a worktree; `up` builds linux/arm64 here, so an amd64 machine needs arm64 emulation first (`platform/host/README.md`, `host-test.sh` row); the only host state it touches is the installed test-instance script, its reaper units and the one `<app>-test` instance (you run it; `HOST` required) | `make host-test HOST=<alias> ARGS="up <app> \| down \| status \| job-run <app> <job> [--at <RFC3339>] \| install"` |
  | Live host: status page, alerter and collector-timer installer; `verify` is read-only (you run it; `HOST` required) | `make host-status HOST=<alias> ARGS="install"` |
  | Live host: admin portal installer, builds the image on the host, places the inputs and the `admin.yml` route; `install`, `status` (read-only, always exits 0) and `verify` (read-only, exit 1 on a failed check) (you run it; `HOST` required) | `make host-admin HOST=<alias> ARGS="install"` |
  | Live host: nightly backup installer and checks, incl. `run-now` and `init-repo` (you run it; `HOST` required) | `make host-backup HOST=<alias> ARGS="install"` |
  | Live host: restore from the backup, runs `restore.sh` as root over ssh (you run it; `HOST` required) | `make host-restore HOST=<alias> ARGS="list"` |
  | Live host: DESTRUCTIVE admin-only app removal, runs `rm-db.sh` as root over ssh; remove `apps/<name>/` by PR first (you run it; `HOST` required) | `make host-app-rm HOST=<alias> ARGS="<app> --confirm <app> [--stop]"` |
  | Live host: public Access-gate check, run from here (`HOST` required; domain via `PLATFORM_DOMAIN` or `--domain`) | `make host-verify-ingress HOST=<alias> ARGS="--domain D"` |
  | Live host: read-only egress check (`HOST` required) | `make host-verify-egress HOST=<alias> ARGS="--probe"` |
- **GitHub project board:** n/a
- **Issue labels:** n/a
- **PR reviewer:** `GPropersi`
- **Worktree policy:** `build-only`
- **Worktree allowed targets:** `help, lint, test, test-changed, test-app, accept, embed, app-ls, app-which, app-new, app-rehost, app-rename, app-sqlc, app-templ, host-app-ls, host-deploy-user, host-jobs, host-test, app-lock`
- **Worktree link:** `n/a`
- **Worktree setup:** `n/a`
- **Worktree teardown:** `n/a`
- **Worktree ports:** `n/a`
- **Worktree guarded targets:** `n/a`
