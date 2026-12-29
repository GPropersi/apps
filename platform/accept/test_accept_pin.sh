#!/usr/bin/env bash
# Mocked test of the hub pin handling in accept-lib.sh, against REAL scratch git repos (no docker, no network): a pin whose
# commit is missing, without a harness-up target, or without scripts/harness.mjs fails rc 2 naming the sha; a good pin adds a
# detached worktree at that sha, leaves the primary clone's HEAD, branch and working tree alone, and teardown removes it.
# docker and make are stubs.
# shellcheck disable=SC1090,SC1091,SC2016,SC2034
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=../test/lib.sh
. "$here/../test/lib.sh"

LIB="$here/accept-lib.sh"
[ -f "$LIB" ] || { echo "FAIL: $LIB is missing"; exit 1; }
t_init

t_stub docker 0
# The make stub writes a valid hub block to the OUT= argument for harness-up.
cat >"$STUB_BIN/make" <<'EOF'
#!/usr/bin/env bash
printf 'make %s\n' "$*" >>"$CALL_LOG"
out=""
for a in "$@"; do case "$a" in OUT=*) out="${a#OUT=}" ;; esac; done
if [ "$3" = harness-up ] && [ -n "$out" ]; then
  printf '{"project":"pintest","hub_url":"http://127.0.0.1:1","hub_url_internal":"http://delivery-api:8080","hub_network":"n","ntfy_url":"http://127.0.0.1:2","sink_discord_base":"https://test-sink:8443","sink_webhook_base":"https://test-sink:8443","recorder_url":"http://127.0.0.1:3","ca_pem_path":"/x/ca.pem","app_id":"apps_dates","dak_key":"k"}\n' >"$out"
fi
exit 0
EOF
chmod +x "$STUB_BIN/make"

GIT=(git -c user.email=t@example.test -c user.name=tester -c commit.gpgsign=false)
HUB="$T_TMP/hub"
mkdir -p "$HUB/scripts"
git init -q -b main "$HUB"
printf 'other:\n\t@true\n' >"$HUB/Makefile"
"${GIT[@]}" -C "$HUB" add -A
"${GIT[@]}" -C "$HUB" commit -q -m "no harness-up"
SHA_NOTARGET="$(git -C "$HUB" rev-parse HEAD)"
printf 'harness-up:\n\t@true\n' >"$HUB/Makefile"
"${GIT[@]}" -C "$HUB" add -A
"${GIT[@]}" -C "$HUB" commit -q -m "harness-up, no mjs"
SHA_NOMJS="$(git -C "$HUB" rev-parse HEAD)"
printf '// harness\n' >"$HUB/scripts/harness.mjs"
"${GIT[@]}" -C "$HUB" add -A
"${GIT[@]}" -C "$HUB" commit -q -m "good"
SHA_GOOD="$(git -C "$HUB" rev-parse HEAD)"
printf 'local edit\n' >"$HUB/untracked.txt"
SHA_MISSING="$(printf 'a%.0s' {1..40})"

state_of_hub() { printf '%s|%s|%s' "$(git -C "$HUB" rev-parse HEAD)" "$(git -C "$HUB" symbolic-ref HEAD)" "$(git -C "$HUB" status --porcelain)"; }

# drive <sha> <body>: runs init, traps, repo resolution and the pin check in a fresh shell, then the body.
drive() {
  local pin="$T_TMP/pin-$1"
  printf '%s\n' "$1" >"$pin"
  run_cmd env ACCEPT_TESTING=1 ACCEPT_HUB_REPO="$HUB" ACCEPT_PIN_FILE="$pin" ACCEPT_STATE_DIR="$T_TMP/st" ACCEPT_ID_OVERRIDE=pintest \
    bash -c '. "$1"; accept_init; accept_install_traps; accept_resolve_hub_repo; accept_check_pin; '"$2" _ "$LIB"
}

drive "$SHA_MISSING" 'echo REACHED'
expect_rc "a missing commit fails rc 2" 2
expect_out_has "a missing commit names the sha" "$SHA_MISSING"
expect_out_lacks "a missing commit never reaches the body" "REACHED"

drive "$SHA_NOTARGET" 'echo REACHED'
expect_rc "a sha without harness-up fails rc 2" 2
expect_out_has "a sha without harness-up names the sha" "$SHA_NOTARGET"
expect_out_has "a sha without harness-up says so" "harness-up"

drive "$SHA_NOMJS" 'echo REACHED'
expect_rc "a sha without harness.mjs fails rc 2" 2
expect_out_has "a sha without harness.mjs names the sha" "$SHA_NOMJS"
expect_out_has "a sha without harness.mjs says so" "scripts/harness.mjs"

# A malformed pin file is rejected before git is asked.
printf 'not-a-sha\n' >"$T_TMP/pin-bad"
run_cmd env ACCEPT_TESTING=1 ACCEPT_HUB_REPO="$HUB" ACCEPT_PIN_FILE="$T_TMP/pin-bad" ACCEPT_STATE_DIR="$T_TMP/st" ACCEPT_ID_OVERRIDE=pintest \
  bash -c '. "$1"; accept_init; accept_install_traps; accept_resolve_hub_repo; accept_check_pin' _ "$LIB"
expect_rc "a malformed pin fails rc 2" 2
expect_out_has "a malformed pin says so" "40-hex"

before="$(state_of_hub)"
drive "$SHA_GOOD" 'accept_hub_up apps_dates; wt="$ACCEPT_STATE/hub"; echo "WT_HEAD=$(git -C "$wt" rev-parse HEAD)"; echo "WT_BRANCH=$(git -C "$wt" symbolic-ref -q HEAD || echo detached)"; echo "WT_LISTED=$(git -C "$ACCEPT_HUB_REPO_RESOLVED" worktree list | wc -l)"; echo "HUB_APP=$HUB_APP_ID"'
expect_rc "a good pin runs to the end" 0
expect_out_has "the worktree is at the pinned sha" "WT_HEAD=$SHA_GOOD"
expect_out_has "the worktree is detached" "WT_BRANCH=detached"
expect_out_has "the worktree is listed beside the primary" "WT_LISTED=2"
expect_out_has "the block was parsed" "HUB_APP=apps_dates"
expect_calls_has "harness-up ran with the run's project" "harness-up PROJECT=pintest OUT="
expect_calls_has "harness-down ran in teardown" "harness-down PROJECT=pintest"
after="$(state_of_hub)"
expect_eq "the primary clone's HEAD, branch and working tree are unchanged" "$after" "$before"
expect_eq "teardown removed the worktree entry" "$(git -C "$HUB" worktree list | wc -l)" "1"
if [ -e "$T_TMP/st/pintest" ]; then _fail "teardown removes the state dir"; else _pass; fi

t_finish
