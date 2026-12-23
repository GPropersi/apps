#!/usr/bin/env bash
# Tests for installer-notice.sh against scratch git repos (the script resolves lib/hosts.sh, hosts.txt and the installers
# from the git toplevel of its cwd): payload and installer-file mapping, table order, one notice per host, diverged base,
# deleted payload, shared payload, bad and all-zero SHAs, a hanging git, the real installers' markers, and the shape of
# the step in the real ci.yml.
# SC1091: sourced by relative path. SC2154: rc and out are set by run_cmd from lib.sh.
# shellcheck disable=SC1091,SC2154
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=../test/lib.sh
. "$here/../test/lib.sh"
script="$here/installer-notice.sh"
root="$(cd "$here/../.." && pwd)"

t_init
repo=""
# Never inherit an outer repo's git environment (a hook run) or the user's global git config.
unset GIT_DIR GIT_INDEX_FILE GIT_WORK_TREE
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null

g() { git -C "$repo" -c user.name=t -c user.email=t@example.invalid -c commit.gpgsign=false "$@"; }
in_repo() { ( cd "$repo" || exit 99; "$@" ); }
commit() { g add -A; g commit -q -m "$1"; g rev-parse HEAD; }

# newrepo <name>: an empty scratch repo with the real lib/hosts.sh; sets $repo.
newrepo() {
  repo="$T_TMP/$1"
  mkdir -p "$repo/platform/host/lib"
  g init -q
  cp "$root/platform/host/lib/hosts.sh" "$repo/platform/host/lib/hosts.sh"
}

# installer <script> [payload-path...]: a minimal installer carrying one marker per path.
installer() {
  local s="$1" p
  shift
  { echo "#!/usr/bin/env bash"; for p in "$@"; do echo "# BEGIN-PAYLOAD $p"; echo "body"; echo "# END-PAYLOAD $p"; done; } > "$repo/platform/host/$s"
}

# synth: a scratch repo with a small payload map; echoes the first commit.
synth() {
  newrepo "$1"
  printf 'alpha data jobs\nbeta status admin\ngamma deploy-user\n' > "$repo/platform/host/hosts.txt"
  local s
  for s in install-deploy-user.sh install-claude-access.sh write-access-env.sh install-ingress.sh install-data.sh install-backup.sh install-jobs.sh install-status.sh install-admin.sh install-test-instance.sh; do
    installer "$s"
  done
  installer install-jobs.sh p/jobs.txt
  installer install-data.sh p/data.txt
  installer install-ingress.sh p/shared.txt
  installer install-status.sh p/shared.txt
  mkdir -p "$repo/p"
  echo 1 > "$repo/p/jobs.txt"; echo 1 > "$repo/p/data.txt"; echo 1 > "$repo/p/shared.txt"; echo 1 > "$repo/p/other.txt"
  commit base
}

n() { echo "::notice title=Host update needed::After merge run make host-converge HOST=$1 (changed: $2)"; }

synth s1 >/dev/null
b="$(g rev-parse HEAD)"
echo 2 > "$repo/p/jobs.txt"
c="$(commit payload)"
run_cmd in_repo "$script" "$b" "$c"
expect_rc "payload change rc" 0
expect_eq "a payload path maps to its installer" "$out" "$(n alpha jobs)"

echo 2 > "$repo/platform/host/install-admin.sh"
c2="$(commit installer-file)"
run_cmd in_repo "$script" "$c" "$c2"
expect_eq "an installer file maps to its component" "$out" "$(n beta admin)"

echo 2 > "$repo/p/other.txt"
c3="$(commit unrelated)"
run_cmd in_repo "$script" "$c2" "$c3"
expect_rc "unrelated rc" 0
expect_eq "an unrelated change prints nothing" "$out" ""

echo 3 > "$repo/p/jobs.txt"
echo 3 > "$repo/p/data.txt"
c4="$(commit two)"
run_cmd in_repo "$script" "$c3" "$c4"
expect_eq "two components print in table order" "$out" "$(n alpha 'data, jobs')"

echo 3 > "$repo/p/shared.txt"
c5="$(commit shared)"
run_cmd in_repo "$script" "$c4" "$c5"
expect_eq "a path in two installers names both, one notice per host" "$out" "$(n beta status)"

echo 4 > "$repo/platform/host/install-deploy-user.sh"
echo 4 > "$repo/p/data.txt"
c6="$(commit multi-host)"
run_cmd in_repo "$script" "$c5" "$c6"
expect_eq "two hosts get one notice each, an unaffected host none" "$out" "$(n alpha data)
$(n gamma deploy-user)"

echo 4 > "$repo/platform/host/install-test-instance.sh"
c7="$(commit unlisted-component)"
run_cmd in_repo "$script" "$c6" "$c7"
expect_eq "a component no host lists prints nothing" "$out" ""

g rm -q p/jobs.txt
c8="$(commit delete-payload)"
run_cmd in_repo "$script" "$c7" "$c8"
expect_eq "a deleted payload path still maps to its installer" "$out" "$(n alpha jobs)"

# Installers rewritten without their markers (and the payload files gone): the installer files themselves map.
installer install-jobs.sh
g rm -q p/data.txt
installer install-data.sh
c9="$(commit drop-marker-and-file)"
run_cmd in_repo "$script" "$c8" "$c9"
expect_eq "installer file edits map even when the markers are gone" "$out" "$(n alpha 'data, jobs')"

# A diverged base: main moved after the branch point.
synth s2 >/dev/null
b="$(g rev-parse HEAD)"
main_branch="$(g rev-parse --abbrev-ref HEAD)"
g checkout -q -b feature
echo 2 > "$repo/p/jobs.txt"
feat="$(commit feature-change)"
g checkout -q "$main_branch"
echo 2 > "$repo/p/data.txt"
moved="$(commit main-moved)"
run_cmd in_repo "$script" "$moved" "$feat"
expect_eq "a diverged base names only what the branch changed" "$out" "$(n alpha jobs)"

# Bad inputs: always a warning and exit 0.
run_cmd in_repo "$script" "not-a-sha" "$feat"
expect_rc "bad base rc" 0
expect_out_has "bad base warns" "::warning"
zero="$(printf '0%.0s' $(seq 40))"
run_cmd in_repo "$script" "$zero" "$feat"
expect_rc "all-zero base rc" 0
expect_out_has "all-zero base warns" "::warning"
run_cmd in_repo "$script"
expect_rc "no arguments rc" 0
expect_out_has "no arguments warns" "::warning"
plain="$T_TMP/not-a-repo"
mkdir -p "$plain"
# shellcheck disable=SC2016 # single quotes intentional: the inner bash expands $1..$3
run_cmd bash -c 'cd "$1" && GIT_CEILING_DIRECTORIES="$2" "$3" a b' _ "$plain" "$T_TMP" "$script"
expect_rc "outside a work tree rc" 0
expect_out_has "outside a work tree warns" "::warning"

# A hanging git ends in a warning and exit 0 within seconds (the shim ends in exec sleep, so the timeout signals the
# sleeper itself and no orphan holds the output pipe).
mkdir -p "$T_TMP/hang-bin"
printf '#!/bin/sh\nexec sleep 30\n' > "$T_TMP/hang-bin/git"
chmod +x "$T_TMP/hang-bin/git"
start=$SECONDS
run_cmd in_repo env PATH="$T_TMP/hang-bin:$PATH" NOTICE_GIT_TIMEOUT=1 "$script" "$b" "$feat"
elapsed=$((SECONDS - start))
expect_rc "hanging git rc" 0
expect_out_has "hanging git warns" "::warning"
if [ "$elapsed" -lt 15 ]; then _pass; else _fail "hanging git ends within 15 s" "took ${elapsed}s"; fi

# Only the marker read (git show) hangs: still a warning and exit 0, not a silently dropped notice.
real_git="$(command -v git)"
mkdir -p "$T_TMP/show-bin"
printf '#!/bin/sh\ncase " $* " in *" show "*) exec sleep 30 ;; esac\nexec %s "$@"\n' "$real_git" > "$T_TMP/show-bin/git"
chmod +x "$T_TMP/show-bin/git"
start=$SECONDS
run_cmd in_repo env PATH="$T_TMP/show-bin:$PATH" NOTICE_GIT_TIMEOUT=2 "$script" "$b" "$feat"
elapsed=$((SECONDS - start))
expect_rc "hanging git show rc" 0
expect_out_has "hanging git show warns" "::warning"
if [ "$elapsed" -lt 30 ]; then _pass; else _fail "hanging git show ends within 30 s" "took ${elapsed}s"; fi

# Only git cat-file hangs: the timeout branch warns (rc 124) and prints no notice.
mkdir -p "$T_TMP/cat-bin"
printf '#!/bin/sh\ncase " $* " in *" cat-file "*) exec sleep 30 ;; esac\nexec %s "$@"\n' "$real_git" > "$T_TMP/cat-bin/git"
chmod +x "$T_TMP/cat-bin/git"
start=$SECONDS
run_cmd in_repo env PATH="$T_TMP/cat-bin:$PATH" NOTICE_GIT_TIMEOUT=1 "$script" "$b" "$feat"
elapsed=$((SECONDS - start))
expect_rc "hanging git cat-file rc" 0
expect_out_has "hanging git cat-file warns" "git timed out reading"
if [ "$elapsed" -lt 30 ]; then _pass; else _fail "hanging git cat-file ends within 30 s" "took ${elapsed}s"; fi

# A bad head SHA warns and exits 0.
run_cmd in_repo "$script" "$b" "not-a-sha"
expect_rc "bad head rc" 0
expect_out_has "bad head warns" "cannot resolve head"

# An installer absent at both revs (cat-file fails, the loop continues) does not stop the other components' notices.
synth s3 >/dev/null
g rm -q platform/host/install-status.sh
b3="$(commit drop-status-installer)"
echo 2 > "$repo/p/jobs.txt"
c3a="$(commit jobs-after-drop)"
run_cmd in_repo "$script" "$b3" "$c3a"
expect_rc "installer absent at both revs rc" 0
expect_eq "an installer absent at both revs is skipped, others still notify" "$out" "$(n alpha jobs)"

# An installer deleted at head is itself a changed path and maps to its component.
g rm -q platform/host/install-admin.sh
c3b="$(commit delete-admin-installer)"
run_cmd in_repo "$script" "$c3a" "$c3b"
expect_rc "installer deleted at head rc" 0
expect_eq "a deleted installer file maps to its component" "$out" "$(n beta admin)"

# git diff failing warns and exits 0.
mkdir -p "$T_TMP/diff-bin"
printf '#!/bin/sh\ncase " $* " in *" diff "*) exit 1 ;; esac\nexec %s "$@"\n' "$real_git" > "$T_TMP/diff-bin/git"
chmod +x "$T_TMP/diff-bin/git"
run_cmd in_repo env PATH="$T_TMP/diff-bin:$PATH" "$script" "$b3" "$c3a"
expect_rc "failing git diff rc" 0
expect_out_has "failing git diff warns" "failed"

# Real installers and markers: a regression in a marker or the table fails here.
real() {
  newrepo "$1"
  cp "$root/platform/host/hosts.txt" "$repo/platform/host/hosts.txt"
  cp "$root"/platform/host/install-*.sh "$root/platform/host/write-access-env.sh" "$repo/platform/host/"
  commit real-base
}
touch_path() { mkdir -p "$repo/$(dirname "$1")"; echo "$2" >> "$repo/$1"; commit "touch $1"; }
real r1 >/dev/null
rb="$(g rev-parse HEAD)"
rc1="$(touch_path platform/jobs/compose.yaml x)"
run_cmd in_repo "$script" "$rb" "$rc1"
expect_out_has "real: platform/jobs/compose.yaml names jobs" "jobs"
expect_out_has "real: the notice names the host" "make host-converge HOST=homepi1 (changed: "
rc2="$(touch_path platform/host/platform.sh x)"
run_cmd in_repo "$script" "$rc1" "$rc2"
expect_out_has "real: platform/host/platform.sh names deploy-user" "(changed: deploy-user"
rc3="$(touch_path platform/access/cmd/admin-portal/guard.go x)"
run_cmd in_repo "$script" "$rc2" "$rc3"
expect_eq "real: an admin-only payload names exactly admin" "$out" "$(n homepi1 admin)"
rc4="$(touch_path platform/status/route.yml.tmpl x)"
run_cmd in_repo "$script" "$rc3" "$rc4"
expect_eq "real: platform/status/route.yml.tmpl names ingress and status" "$out" "$(n homepi1 'ingress, status')"

# The real ci.yml: the lint job's notice step.
ci="$root/.github/workflows/ci.yml"
lint_job="$(awk '/^  lint:/ { on = 1; next } on && /^  [A-Za-z0-9_-]+:/ { exit } on { print }' "$ci")"
step="$(awk '/- name: Installer change notice/ { on = 1 } on { print }' <<<"$lint_job")"
expect_out_has_text "$lint_job" "- name: Installer change notice" "ci.yml: the lint job holds the notice step"
expect_out_has_text "$step" "continue-on-error: true" "ci.yml: the step has continue-on-error: true"
expect_out_has_text "$step" "if: always()" "ci.yml: the step has if: always()"
expect_out_has_text "$step" "timeout-minutes:" "ci.yml: the step has a timeout"
expect_out_has_text "$step" "github.event.pull_request.base.sha" "ci.yml: env has the pull_request base"
expect_out_has_text "$step" "github.event.pull_request.head.sha" "ci.yml: env has the pull_request head"
expect_out_has_text "$step" "github.event.before" "ci.yml: env has the push before"
expect_out_has_text "$step" "github.sha" "ci.yml: env has the push sha"
run_line="$(grep -F 'platform/ci/installer-notice.sh' <<<"$step")"
if grep -Eq 'installer-notice\.sh "\$[A-Z_]+" "\$[A-Z_]+"' <<<"$run_line"; then _pass; else _fail "ci.yml: the run calls the script with two env-var arguments" "line: $run_line"; fi
# shellcheck disable=SC2016 # literal ${{ is the text being searched for, not an expansion
if grep -F '${{' <<<"$run_line" >/dev/null; then _fail "ci.yml: no \${{ }} in the run line" "line: $run_line"; else _pass; fi
lint_n="$(grep -n -F -- '- name: Lint' <<<"$lint_job" | head -n1 | cut -d: -f1)"
step_n="$(grep -n -F -- '- name: Installer change notice' <<<"$lint_job" | head -n1 | cut -d: -f1)"
if [ -n "$lint_n" ] && [ -n "$step_n" ] && [ "$step_n" -gt "$lint_n" ]; then _pass; else _fail "ci.yml: the notice step sits after the Lint step" "lint=$lint_n step=$step_n"; fi
if grep -q 'fetch-depth: 0' <<<"$lint_job"; then _pass; else _fail "ci.yml: the lint checkout keeps fetch-depth: 0"; fi

t_finish
