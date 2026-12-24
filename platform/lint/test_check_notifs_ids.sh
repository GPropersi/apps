#!/usr/bin/env bash
# Tests for check-notifs-ids.sh against scratch git repos: presence, shape, uniqueness, and immutability against a
# merge base (unchanged, changed, removed, backfilled, renamed via previous_names, app deleted, missing base), and the
# reviewed exception file notifs-id-changes.txt (listed change, unlisted, wrong ids, removal, malformed, duplicate).
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
check="$here/check-notifs-ids.sh"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

passed=0
failed=0

git_q() { git -C "$root" -c user.name=t -c user.email=t@example.test "$@"; }

new_root() {
  root="$tmp/root-$RANDOM"
  mkdir -p "$root"
  git -C "$root" init -q -b main
}

# put_app <dir> <yaml text (printf %b)>
put_app() {
  mkdir -p "$root/apps/$1"
  printf '%b' "$2" > "$root/apps/$1/app.yaml"
}

# commit_base: commit everything and tag it `base`.
commit_base() {
  git_q add -A
  git_q commit -q -m base
  git_q tag -f base > /dev/null
}

commit_head() {
  git_q add -A
  git_q commit -q -m head --allow-empty
}

run_check() {
  rc=0
  out="$(GITHUB_EVENT_NAME="${CHK_EVENT:-pull_request}" "$check" --root "$root" --base "${CHK_BASE:-base}" 2>&1)" || rc=$?
}

expect_pass() {
  if [ "$rc" -eq 0 ]; then passed=$((passed + 1)); else failed=$((failed + 1)); echo "FAIL: $1 (rc=$rc)"; echo "$out"; fi
}

# expect_fail <label> <regex the output must match>
expect_fail() {
  if [ "$rc" -eq 1 ] && grep -qE -- "$2" <<< "$out"; then
    passed=$((passed + 1))
  else
    failed=$((failed + 1)); echo "FAIL: $1 (rc=$rc, wanted /$2/)"; echo "$out"
  fi
}

new_root; put_app one 'name: one\nnotifs_id: a1b2c3d4e5\n'; commit_base; run_check
expect_pass "a valid id, unchanged"

new_root; put_app one 'name: one\n'; commit_base; run_check
expect_fail "no notifs_id" "^apps/one/app.yaml: no notifs_id"

new_root; put_app one 'name: one\nnotifs_id: Bad-Id\n'; commit_base; run_check
expect_fail "invalid id" "^apps/one/app.yaml: notifs_id 'Bad-Id' is not valid"

new_root; put_app one 'name: one\nnotifs_id: samesame01\n'; put_app two 'name: two\nnotifs_id: samesame01\n'; commit_base; run_check
expect_fail "duplicate id" "notifs_id 'samesame01' is already used by apps/one/app.yaml"

new_root; put_app one 'name: one\nnotifs_id: a1b2c3d4e5\n'; commit_base
put_app one 'name: one\nnotifs_id: zzzzzzzzzz\n'; commit_head; run_check
expect_fail "changed id" "notifs_id of 'one' changed from 'a1b2c3d4e5' to 'zzzzzzzzzz'"

new_root; put_app one 'name: one\nnotifs_id: a1b2c3d4e5\n'; commit_base
put_app one 'name: one\n'; commit_head; run_check
expect_fail "removed id" "no notifs_id"
expect_fail "removed id: immutability names the change" "changed from 'a1b2c3d4e5' to '<none>'"

new_root; put_app one 'name: one\nnotifs_id: a1b2c3d4e5\n'; put_app two 'name: one\nnotifs_id: b1b2c3d4e5\n'; commit_base; run_check
expect_fail "a duplicate app name" "name 'one' is already declared by apps/one/app.yaml"

new_root; put_app my-app 'name: my-app\nnotifs: true\n'; commit_base
put_app my-app 'name: my-app\nnotifs: true\nnotifs_id: my_app\n'; commit_head; run_check
expect_pass "backfill: a notifs app gets its legacy stem (name with - as _)"

new_root; put_app my-app 'name: my-app\nnotifs: true\n'; commit_base
put_app my-app 'name: my-app\nnotifs: true\nnotifs_id: a1b2c3d4e5\n'; commit_head; run_check
expect_fail "backfill: a notifs app with any other value" "must be its legacy stem 'my_app' \\(got 'a1b2c3d4e5'\\)"

new_root; put_app plain 'name: plain\n'; commit_base
put_app plain 'name: plain\nnotifs_id: a1b2c3d4e5\n'; commit_head; run_check
expect_pass "backfill: a non-notifs app gets a new-format id"

new_root; put_app plain 'name: plain\n'; commit_base
put_app plain 'name: plain\nnotifs_id: plain\n'; commit_head; run_check
expect_fail "backfill: a non-notifs app with a legacy-looking id" "must match \\^\\[a-z\\]\\[a-z0-9\\]\\{9\\}\\\$"

new_root; put_app plain 'name: plain\nnotifs_id: a1b2c3d4e5\n'; commit_base
put_app plain 'name: plain\nnotifs: true\nnotifs_id: a1b2c3d4e5\n'; commit_head; run_check
expect_pass "a non-notifs app later setting notifs: true keeps its id"

new_root; put_app one 'name: one\nnotifs_id: a1b2c3d4e5\n'; commit_base
put_app two 'name: two\nnotifs_id: b1b2c3d4e5\n'; commit_head; run_check
expect_pass "a new app with a new-format id passes"

new_root; put_app one 'name: one\nnotifs_id: a1b2c3d4e5\n'; commit_base
put_app two 'name: two\nnotifs_id: two\n'; commit_head; run_check
expect_fail "a new app with a legacy-format id" "notifs_id 'two' of new app 'two' must match"

new_root; put_app one 'name: one\nnotifs_id: chores\n'; put_app two 'name: two\nnotifs_id: chores_2\n'; commit_base; run_check
expect_fail "an underscore-extension of another id" "notifs_id 'chores_2' is an underscore-extension of 'chores'"

new_root; put_app one 'name: one\nnotifs_id: a1b2c3d4e5\n'; commit_base
put_app one 'name: renamed\nnotifs_id: a1b2c3d4e5\nprevious_names:\n  - one\n'; commit_head; run_check
expect_pass "a rename keeps the id"

new_root; put_app one 'name: one\nnotifs_id: a1b2c3d4e5\n'; commit_base
put_app one 'name: renamed\nnotifs_id: zzzzzzzzzz\nprevious_names:\n  - one\n'; commit_head; run_check
expect_fail "a rename that changes the id" "notifs_id of 'renamed' changed from 'a1b2c3d4e5' to 'zzzzzzzzzz'"

new_root; put_app one 'name: one\nnotifs_id: a1b2c3d4e5\n'; put_app two 'name: two\nnotifs_id: b1b2c3d4e5\n'; commit_base
git_q rm -q -r apps/one; commit_head; run_check
expect_pass "a deleted app has nothing to compare"

new_root; put_app one 'name: one\nnotifs_id: a1b2c3d4e5\n'; commit_base
CHK_BASE=nonexistent run_check
expect_fail "missing base fails closed" "no merge base"

new_root; put_app one 'name: one\nnotifs_id: a1b2c3d4e5\n'; commit_base
CHK_EVENT=push CHK_BASE=nonexistent run_check
expect_pass "missing base on a push event is skipped"

# ---- the reviewed exception file platform/lint/notifs-id-changes.txt ----
# put_changes <text (printf %b)>
put_changes() {
  mkdir -p "$root/platform/lint"
  printf '%b' "$1" > "$root/platform/lint/notifs-id-changes.txt"
}

new_root; put_app birthdays 'name: birthdays\nnotifs: true\nnotifs_id: birthdays\n'; commit_base
put_app birthdays 'name: birthdays\nnotifs: true\nnotifs_id: dates\n'
put_changes '# why: the operator hub rename\n\nbirthdays birthdays dates\n'; commit_head; run_check
expect_pass "exception: a listed change passes"
if grep -qF "allowed by platform/lint/notifs-id-changes.txt" <<< "$out"; then passed=$((passed + 1)); else failed=$((failed + 1)); echo "FAIL: exception: the allowed-change notice is printed"; echo "$out"; fi

new_root; put_app birthdays 'name: birthdays\nnotifs_id: birthdays\n'; commit_base
put_app birthdays 'name: birthdays\nnotifs_id: dates\n'; put_changes 'birthdays birthdays dates'; commit_head; run_check
expect_pass "exception: a listed change passes without a trailing newline"

new_root; put_app birthdays 'name: birthdays\nnotifs_id: dates\n'; commit_base
put_changes '# why: x\n\n'; commit_head; run_check
expect_pass "exception: a comments-only file with an unchanged id passes"

new_root; put_app oldname 'name: oldname\nnotifs_id: oldname\n'; commit_base
put_app oldname 'name: newname\nnotifs_id: newid\nprevious_names:\n  - oldname\n'; put_changes 'newname oldname newid\n'; commit_head; run_check
expect_pass "exception: a renamed app's listed change, keyed on the new name, passes"

new_root; put_app oldname 'name: oldname\nnotifs_id: oldname\n'; commit_base
put_app oldname 'name: newname\nnotifs_id: newid\nprevious_names:\n  - oldname\n'; put_changes 'oldname oldname newid\n'; commit_head; run_check
expect_fail "exception: a renamed app's entry keyed on the old name does not apply" "notifs_id of 'newname' changed from 'oldname' to 'newid'"

new_root; put_app birthdays 'name: birthdays\nnotifs_id: birthdays\n'; put_app other 'name: other\nnotifs_id: a1b2c3d4e5\n'; commit_base
put_app birthdays 'name: birthdays\nnotifs_id: dates\n'; put_app other 'name: other\nnotifs_id: zzzzzzzzzz\n'
put_changes 'birthdays birthdays dates\n'; commit_head; run_check
expect_fail "exception: an unlisted change still fails" "notifs_id of 'other' changed from 'a1b2c3d4e5' to 'zzzzzzzzzz'"

new_root; put_app birthdays 'name: birthdays\nnotifs_id: birthdays\n'; commit_base
put_app birthdays 'name: birthdays\nnotifs_id: dates2\n'; put_changes 'birthdays birthdays dates\n'; commit_head; run_check
expect_fail "exception: a different new id fails" "notifs_id of 'birthdays' changed from 'birthdays' to 'dates2'"

new_root; put_app birthdays 'name: birthdays\nnotifs_id: birthdays\n'; put_app two 'name: two\nnotifs_id: b1b2c3d4e5\n'; commit_base
put_app birthdays 'name: birthdays\nnotifs_id: dates\n'; put_changes 'two birthdays dates\n'; commit_head; run_check
expect_fail "exception: an entry for another app name does not apply" "notifs_id of 'birthdays' changed from 'birthdays' to 'dates'"

new_root; put_app birthdays 'name: birthdays\nnotifs_id: older\n'; commit_base
put_app birthdays 'name: birthdays\nnotifs_id: dates\n'; put_changes 'birthdays birthdays dates\n'; commit_head; run_check
expect_fail "exception: a different old id does not apply" "notifs_id of 'birthdays' changed from 'older' to 'dates'"

new_root; put_app birthdays 'name: birthdays\nnotifs_id: birthdays\n'; commit_base
put_app birthdays 'name: birthdays\n'; put_changes 'birthdays birthdays dates\n'; commit_head; run_check
expect_fail "exception: a removal is never exempt" "changed from 'birthdays' to '<none>'"

for bad in 'birthdays birthdays' 'birthdays birthdays dates extra' 'birthdays birthdays dates # why' \
  'birthdays birthdays Dates' 'Birthdays birthdays dates' 'birthdays birthdays birthdays' 'birthdays birthdays dates\r'; do
  new_root; put_app birthdays 'name: birthdays\nnotifs_id: birthdays\n'; commit_base
  put_app birthdays 'name: birthdays\nnotifs_id: dates\n'; put_changes "# ok\n$bad\n"; commit_head; run_check
  expect_fail "exception: malformed entry '$bad' fails the lint" "^platform/lint/notifs-id-changes.txt:2: malformed entry"
done

new_root; put_app one 'name: one\nnotifs_id: a1b2c3d4e5\n'; put_changes 'one x\n'; commit_base; run_check
expect_fail "exception: a malformed entry fails even with no change" "notifs-id-changes.txt:1: malformed entry"

new_root; put_app birthdays 'name: birthdays\nnotifs_id: birthdays\n'; commit_base
put_app birthdays 'name: birthdays\nnotifs_id: dates\n'; put_changes 'birthdays birthdays dates\nbirthdays birthdays dates\n'; commit_head; run_check
expect_fail "exception: a duplicate entry fails" "notifs-id-changes.txt:2: duplicate entry"

new_root; put_app birthdays 'name: birthdays\nnotifs_id: birthdays\n'; put_app chores 'name: chores\nnotifs_id: dates_x\n'; commit_base
put_app birthdays 'name: birthdays\nnotifs_id: dates\n'; put_changes 'birthdays birthdays dates\n'; commit_head; run_check
expect_fail "exception: the other rules still apply to the new id" "notifs_id 'dates_x' is an underscore-extension of 'dates'"

new_root; put_app birthdays 'name: birthdays\nnotifs_id: birthdays\n'; put_app two 'name: two\nnotifs_id: dates\n'; commit_base
put_app birthdays 'name: birthdays\nnotifs_id: dates\n'; put_changes 'birthdays birthdays dates\n'; commit_head; run_check
expect_fail "exception: the new id must still be unique" "notifs_id 'dates' is already used by"

echo "check-notifs-ids tests: $passed passed, $failed failed"
[ "$failed" -eq 0 ]
