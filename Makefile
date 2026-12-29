.DEFAULT_GOAL := help
.PHONY: help lint test test-changed test-app accept embed app-ls app-which app-sqlc app-lock app-templ app-new app-rehost app-rename host-app-ls host-deploy-user host-claude-access host-verify-egress host-ingress host-access-env host-access-user host-data host-jobs host-status host-admin host-backup host-restore host-app-rm host-verify-ingress host-test host-converge host-drift

# Live-host targets (host-*) stream a script to the app host over SSH. HOST (an ssh alias) is required, with no
# default alias; ARGS is passed to the script. They are for you to run, never inside a worktree.
# ARGS is expanded unquoted (word-split and globbed), so a --pubkey-file path must not contain spaces or glob
# characters (* ? [).
export HOST
export ARGS
export CONFIRM
export PUBKEY_FILE
export APP
export TEMPLATE

# The pinned sqlc generator (exact version and digest) used by app-sqlc.
SQLC_IMAGE := sqlc/sqlc:1.30.0@sha256:b8d1092c720438e093a231e75eba5d55b7696122f390292acabd5b6d3e986a12

# test-changed compares against BASE (a git ref); an unresolvable ref selects every test. Defined before it is
# exported (the other way round exports it empty) and read as "$$BASE" in the recipe so its value is never shell text.
BASE ?= origin/main
export BASE

help: ## Show this help
	@awk 'BEGIN {FS = ":.*## "} /^[a-zA-Z_-]+:.*## / {printf "  %-18s %s\n", $$1, $$2}' $(MAKEFILE_LIST)

lint: ## Public-repo hygiene, embedded-payload drift check, app.yaml registry validation, call-fixture and acceptance-manifest contracts, per-app contract (tests, pinned Dockerfile, numeric USER, access scope for all five templates), go-react and go-htmx helper copies identical to the go-react template, Python exact pins + pinned uv/python images, Node exact pins + lockfiles + pinned node image, Go pin + builder digest + gofmt + vet, shellcheck (pinned version) on tracked *.sh
	@platform/lint/check-public-hygiene.sh
	@platform/lint/embed-payloads.sh --check
	@platform/registry/validate-tracked.sh
	@platform/lint/check-apps.sh
	@platform/lint/check-notifs-ids.sh
	@platform/lint/check-call-fixtures.sh
	@platform/lint/check-accept-manifest.sh
	@platform/lint/check-test-classes.sh
	@platform/lint/check-workflows.sh
	@platform/lint/check-template-copies.sh
	@platform/lint/check-python.sh
	@platform/lint/check-node.sh
	@platform/lint/check-go.sh
	@want=$$(cat platform/lint/SHELLCHECK_VERSION); have=$$(shellcheck --version 2>/dev/null | sed -n 's/^version: //p'); \
	[ "$$have" = "$$want" ] || { echo "lint: shellcheck $$want required (platform/lint/SHELLCHECK_VERSION), found $${have:-none}" >&2; exit 1; }
	@git ls-files -z -- '*.sh' | xargs -0 -r -P "$$(nproc 2>/dev/null || echo 4)" -n 16 shellcheck

test: ## Run every platform/**/test_*.sh, apps/<name>/test_*.sh and templates/<name>/test_*.sh (discovered on disk; zero found is an error; knobs TEST_JOBS, TEST_DOCKER_JOBS, TEST_VERBOSE, TEST_FILE_TIMEOUT, TEST_SHARD=<i>/<n>, TEST_SHARD_WEIGHTS=<file> with TEST_SHARD)
	@platform/test/run.sh

test-changed: ## Run only the tests the change since BASE needs (platform/test/areas.map); unclear or failing selection runs all (knobs TEST_JOBS, TEST_DOCKER_JOBS, TEST_VERBOSE, TEST_FILE_TIMEOUT, TEST_SHARD=<i>/<n>, TEST_SHARD_WEIGHTS=<file> with TEST_SHARD)
	@sel=$$(platform/test/select.sh --base "$$BASE") || exit 1; \
	[ -n "$$sel" ] || { echo "no tests selected"; exit 0; }; \
	printf '%s\n' "$$sel" | xargs -d '\n' platform/test/run.sh

test-app: ## Run one app's apps/<name>/test_*.sh (APP=<name>; an invalid name or an app with no tests is an error; knobs TEST_JOBS, TEST_DOCKER_JOBS, TEST_VERBOSE, TEST_FILE_TIMEOUT, TEST_SHARD=<i>/<n>, TEST_SHARD_WEIGHTS=<file> with TEST_SHARD)
	@bad() { echo 'usage: make test-app APP=<name> (lowercase letters, digits, hyphens; 2-31 characters, starting with a letter)' >&2; exit 2; }; \
	case "$$APP" in [a-z]*) ;; *) bad ;; esac; \
	case "$$APP" in *[!a-z0-9-]*) bad ;; esac; \
	[ "$${#APP}" -ge 2 ] && [ "$${#APP}" -le 31 ] || bad; \
	files=$$(find "apps/$$APP" -maxdepth 1 -name 'test_*.sh' 2>/dev/null | LC_ALL=C sort); \
	[ -n "$$files" ] || { echo "test-app: no apps/$$APP/test_*.sh found" >&2; exit 1; }; \
	printf '%s\n' "$$files" | xargs -d '\n' platform/test/run.sh

accept: ## Dev only: run an app's local acceptance scenarios against a real hub (APP=<name> [SCENARIO=<name>] [TRIVIAL=1]; needs docker, node and the sibling 4irl-notifs clone)
	@bad() { echo 'usage: make accept APP=<name> [SCENARIO=<name>] [TRIVIAL=1] (APP: lowercase letters, digits, hyphens; 2-31 characters, starting with a letter)' >&2; exit 2; }; \
	case "$$APP" in [a-z]*) ;; *) bad ;; esac; \
	case "$$APP" in *[!a-z0-9-]*) bad ;; esac; \
	[ "$${#APP}" -ge 2 ] && [ "$${#APP}" -le 31 ] || bad; \
	case "$$SCENARIO" in "" | [a-z]*) ;; *) bad ;; esac; \
	case "$$SCENARIO" in *[!a-z0-9-]*) bad ;; esac; \
	[ "$${#SCENARIO}" -le 32 ] || bad; \
	case "$$TRIVIAL" in "" | 1) ;; *) bad ;; esac; \
	[ -z "$$SCENARIO" ] || [ -z "$$TRIVIAL" ] || bad; \
	set -- --app "$$APP"; \
	[ -z "$$SCENARIO" ] || set -- "$$@" --scenario "$$SCENARIO"; \
	[ -z "$$TRIVIAL" ] || set -- "$$@" --trivial; \
	exec platform/accept/accept-run.sh "$$@"

embed: ## Regenerate the payloads embedded in platform/host/install-*.sh from their tracked sources
	@platform/lint/embed-payloads.sh

host-deploy-user: ## LIVE: deploy identity installer (HOST=<alias> ARGS="install --pubkey-file PATH"; default status)
	@[ -n "$$HOST" ] || { echo 'usage: make host-deploy-user HOST=<ssh-alias> [ARGS="install --pubkey-file PATH | status | verify"]' >&2; exit 2; }
	@platform/host/install-deploy-user.sh $${ARGS:-status} --host "$$HOST"

host-claude-access: ## LIVE: claude identity installer (HOST=<alias> ARGS="install --pubkey-file PATH"; default status)
	@[ -n "$$HOST" ] || { echo 'usage: make host-claude-access HOST=<ssh-alias> [ARGS="install --pubkey-file PATH | status | verify"]' >&2; exit 2; }
	@platform/host/install-claude-access.sh $${ARGS:-status} --host "$$HOST"

host-ingress: ## LIVE: ingress stack installer (HOST=<alias> ARGS="install | verify | verify --live [--hold]"; default status)
	@[ -n "$$HOST" ] || { echo 'usage: make host-ingress HOST=<ssh-alias> [ARGS="install | status | verify | verify --live [--hold]"]' >&2; exit 2; }
	@platform/host/install-ingress.sh $${ARGS:-status} --host "$$HOST"

host-access-env: ## LIVE: write /etc/platform/access.env from ACCESS_* env or the GitHub environment variables (HOST=<alias> [ARGS="--force | --check | --env NAME"])
	@[ -n "$$HOST" ] || { echo 'usage: make host-access-env HOST=<ssh-alias> [ARGS="--force | --check | --env NAME"]' >&2; exit 2; }
	@platform/host/write-access-env.sh $$ARGS --host "$$HOST"

host-access-user: ## LIVE: add/remove/list Cloudflare Access group members on HOST (ARGS="ls|add <email>|rm <email>|init|--check [--yes]")
	@[ -n "$$HOST" ] || { echo 'usage: make host-access-user HOST=<ssh-alias> ARGS="ls|add <email>|rm <email>|init|--check [--yes]"' >&2; exit 2; }
	@platform/host/access-user.sh --host "$$HOST"

host-data: ## LIVE: shared Postgres and Redis installer (HOST=<alias> ARGS="install | verify"; default status)
	@[ -n "$$HOST" ] || { echo 'usage: make host-data HOST=<ssh-alias> [ARGS="install | status | verify"]' >&2; exit 2; }
	@platform/host/install-data.sh $${ARGS:-status} --host "$$HOST"

host-jobs: ## LIVE: jobs runner installer (HOST=<alias> ARGS="install | verify"; default status)
	@[ -n "$$HOST" ] || { echo 'usage: make host-jobs HOST=<ssh-alias> [ARGS="install | status | verify"]' >&2; exit 2; }
	@platform/host/install-jobs.sh $${ARGS:-status} --host "$$HOST"

host-converge: ## LIVE: bring every installer of HOST up to date in dependency order (HOST=<alias> [CONFIRM=data|ingress|data,ingress] [PUBKEY_FILE=<path>]; needs a checkout equal to origin/main)
	@[ -n "$$HOST" ] || { echo 'usage: make host-converge HOST=<ssh-alias> [CONFIRM=data|ingress|data,ingress] [PUBKEY_FILE=<path>]' >&2; exit 2; }
	@case "$$CONFIRM" in ''|data|ingress|data,ingress) ;; *) echo 'usage: make host-converge HOST=<ssh-alias> [CONFIRM=data|ingress|data,ingress] [PUBKEY_FILE=<path>]' >&2; exit 2 ;; esac
	@platform/host/converge.sh $${CONFIRM:+--confirm "$$CONFIRM"} $${PUBKEY_FILE:+--pubkey-file "$$PUBKEY_FILE"} "$$HOST"

host-drift: ## LIVE: read-only report of which installer components of HOST are stale (HOST=<alias>|all)
	@[ -n "$$HOST" ] || { echo 'usage: make host-drift HOST=<ssh-alias>|all' >&2; exit 2; }
	@platform/host/drift.sh "$$HOST"

host-test: ## LIVE: throwaway test instance of an app on HOST (HOST=<alias> ARGS="up <app> | down | status | job-run <app> <job> [--at <RFC3339>] | install")
	@[ -n "$$HOST" ] || { echo 'usage: make host-test HOST=<ssh-alias> ARGS="up <app> | down [--app <app>] | status | job-run <app> <job> [--at <RFC3339>] | install"' >&2; exit 2; }
	@# ARGS words must be plain tokens (no spaces or shell metacharacters): the remote shell re-parses them as root.
	@set -f; platform/host/host-test.sh --host "$$HOST" $$ARGS

host-status: ## LIVE: status page, alerter and collector installer (HOST=<alias> ARGS="install | verify"; default status)
	@[ -n "$$HOST" ] || { echo 'usage: make host-status HOST=<ssh-alias> [ARGS="install | status | verify"]' >&2; exit 2; }
	@platform/host/install-status.sh $${ARGS:-status} --host "$$HOST"

host-admin: ## LIVE: admin portal installer (HOST=<alias> ARGS="install | status | verify"; default status)
	@[ -n "$$HOST" ] || { echo 'usage: make host-admin HOST=<ssh-alias> [ARGS="install|status|verify"]' >&2; exit 2; }
	@platform/host/install-admin.sh $${ARGS:-status} --host "$$HOST"

host-backup: ## LIVE: nightly backup installer (HOST=<alias> ARGS="install | restore-only | verify | run-now | init-repo"; default status)
	@[ -n "$$HOST" ] || { echo 'usage: make host-backup HOST=<ssh-alias> [ARGS="install | restore-only | status | verify | run-now | init-repo"]' >&2; exit 2; }
	@platform/host/install-backup.sh $${ARGS:-status} --host "$$HOST"

host-restore: ## LIVE: restore.sh as root over ssh (HOST=<alias> ARGS="list | app APP --into DB | secrets APP | host-files | full --confirm-destroy")
	@[ -n "$$HOST" ] || { echo 'usage: make host-restore HOST=<ssh-alias> ARGS="list | app APP --into DB | secrets APP | host-files | full --confirm-destroy"' >&2; exit 2; }
	@# ARGS words must be plain tokens (no spaces or shell metacharacters): the remote shell re-parses them as root.
	@ssh -o BatchMode=yes -- "$$HOST" sudo -n /opt/platform/backup/restore.sh $$ARGS

host-app-rm: ## LIVE, DESTRUCTIVE: remove a retired app completely over ssh as root (HOST=<alias> ARGS="APP --confirm APP [--stop]")
	@[ -n "$$HOST" ] || { echo 'usage: make host-app-rm HOST=<ssh-alias> ARGS="APP --confirm APP [--stop]"' >&2; exit 2; }
	@# ARGS words must be plain tokens (no spaces or shell metacharacters): the remote shell re-parses them as root.
	@ssh -o BatchMode=yes -- "$$HOST" sudo -n /opt/platform/data/rm-db.sh $$ARGS

app-ls: ## List the registered apps (apps/*/app.yaml), registry only and offline; ignores HOST
	@platform/registry/app-ls.sh

app-which: ## Find the app behind an id, topic, name, old name, hostname, container or database name, offline (Q=<text>); exit 0 one match, 1 none, 2 ambiguous
	@# Only a value given on the make command line counts: an ambient Q in the shell environment is ignored (fail closed).
	@[ "$(origin Q)" = "command line" ] && [ -n "$$Q" ] || { echo 'usage: make app-which Q=<text>' >&2; exit 2; }
	@platform/registry/app-which.sh -- "$$Q"

app-sqlc: ## Regenerate the sqlc Go code with the pinned generator image (TEMPLATE=<name> for templates/<name>, or APP=<name> for apps/<name>; exactly one)
	@dir="$$(platform/scaffold/app-target-dir.sh app-sqlc sqlc.yaml)" || exit $$?; \
	docker run --rm --user "$$(id -u):$$(id -g)" --network none -v "$$PWD/$$dir:/src" -w /src $(SQLC_IMAGE) generate

app-lock: ## Regenerate uv.lock with the pinned uv and Python images, or package-lock.json (root and web/) with the pinned Node image for a Node dir (TEMPLATE=<name> for templates/<name>, or APP=<name> for apps/<name>; exactly one; needs docker and network)
	@dir="$$(platform/scaffold/app-target-dir.sh app-lock 'pyproject.toml|package.json')" || exit $$?; \
	platform/scaffold/app-lock.sh "$$dir"

app-templ: ## Regenerate the go-htmx templ Go code (*_templ.go) with the pinned generator from go.mod (TEMPLATE=<name> for templates/<name>, or APP=<name> for apps/<name>; exactly one)
	@dir="$$(platform/scaffold/app-target-dir.sh app-templ go.mod)" || exit $$?; \
	cd "$$dir" &&GOTOOLCHAIN="go$$(tr -d '[:space:]' < ../../platform/jobs/GO_VERSION)" go tool templ generate

app-new: ## Scaffold apps/<name>/ from a template, offline (NAME=<name> PURPOSE="<one line>" [TEMPLATE=go-react|go-htmx|fastapi-react|flask|node-hono] [OWNER=gpropersi] [DISPLAY_NAME="<text>"]); refusals leave apps/ unchanged
	@# Only values given on the make command line count: an ambient NAME, OWNER, PURPOSE, TEMPLATE or DISPLAY_NAME in the shell environment is ignored (fail closed).
	@[ "$(origin NAME)" = "command line" ] && [ "$(origin PURPOSE)" = "command line" ] && [ -n "$$NAME" ] && [ -n "$$PURPOSE" ] || { echo 'usage: make app-new NAME=<name> PURPOSE="<one line>" [TEMPLATE=go-react|go-htmx|fastapi-react|flask|node-hono] [OWNER=gpropersi] [DISPLAY_NAME="<text>"]' >&2; exit 2; }
	@tpl=go-react; owner=gpropersi; display=""; \
	if [ "$(origin TEMPLATE)" = "command line" ]; then tpl="$$TEMPLATE"; fi; \
	if [ "$(origin OWNER)" = "command line" ]; then owner="$$OWNER"; fi; \
	if [ "$(origin DISPLAY_NAME)" = "command line" ]; then display="$$DISPLAY_NAME"; fi; \
	platform/scaffold/app-new.sh "$$NAME" --template "$$tpl" --owner "$$owner" --purpose "$$PURPOSE" --display-name "$$display"

app-rehost: ## Change only an app's public hostname, offline (APP=<name> HOSTNAME=<label>); refusals leave apps/ unchanged
	@# Only values given on the make command line count: an ambient APP or HOSTNAME (HOSTNAME is set in most shells) is ignored (fail closed).
	@[ "$(origin APP)" = "command line" ] && [ "$(origin HOSTNAME)" = "command line" ] && [ -n "$$APP" ] && [ -n "$$HOSTNAME" ] || { echo 'usage: make app-rehost APP=<name> HOSTNAME=<label>' >&2; exit 2; }
	@platform/scaffold/app-rehost.sh "$$APP" --hostname "$$HOSTNAME"

app-rename: ## Rename an app in the repo and print the ordered live-server checklist, offline (OLD=<name> NEW=<name> [HOSTNAME=<label>] [DISPLAY_NAME=<text>]); refusals leave apps/ unchanged
	@# Only values given on the make command line count: an ambient OLD, NEW, HOSTNAME or DISPLAY_NAME in the shell environment is ignored (fail closed).
	@[ "$(origin OLD)" = "command line" ] && [ "$(origin NEW)" = "command line" ] && [ -n "$$OLD" ] && [ -n "$$NEW" ] || { echo 'usage: make app-rename OLD=<name> NEW=<name> [HOSTNAME=<label>] [DISPLAY_NAME=<text>]' >&2; exit 2; }
	@set -- "$$OLD" "$$NEW"; \
	if [ "$(origin HOSTNAME)" = "command line" ]; then set -- "$$@" --hostname "$$HOSTNAME"; fi; \
	if [ "$(origin DISPLAY_NAME)" = "command line" ]; then set -- "$$@" --display-name "$$DISPLAY_NAME"; fi; \
	platform/scaffold/app-rename.sh "$$@"

host-app-ls: ## LIVE: registered apps plus live container state over ssh (HOST=<alias>; needs the passwordless sudo the other host-* targets use)
	@[ -n "$$HOST" ] || { echo 'usage: make host-app-ls HOST=<ssh-alias>' >&2; exit 2; }
	@tmp=$$(mktemp) || exit 1; \
	if ! ssh "$$HOST" sudo -n /usr/local/bin/platform ls > "$$tmp"; then rm -f "$$tmp"; echo "host-app-ls: platform ls over ssh failed, no table printed" >&2; exit 1; fi; \
	platform/registry/app-ls.sh --live-from "$$tmp"; rc=$$?; rm -f "$$tmp"; exit $$rc

host-verify-ingress: ## LIVE: public Access-gate check from here (HOST=<alias>; domain via PLATFORM_DOMAIN or ARGS="--domain D")
	@[ -n "$$HOST" ] || { echo 'usage: make host-verify-ingress HOST=<ssh-alias> [ARGS="--domain D | --expect-open H | --probe-jobs H"] (or PLATFORM_DOMAIN=D in the environment)' >&2; exit 2; }
	@platform/host/verify-ingress.sh $$ARGS --host "$$HOST"

host-verify-egress: ## LIVE: read-only egress check (HOST=<alias> [ARGS="--probe"])
	@[ -n "$$HOST" ] || { echo 'usage: make host-verify-egress HOST=<ssh-alias> [ARGS="--probe | --probe-inbound"]' >&2; exit 2; }
	@platform/host/verify-egress.sh $$ARGS --host "$$HOST"
