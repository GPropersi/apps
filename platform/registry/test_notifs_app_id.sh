#!/usr/bin/env bash
# Offline test for platform/lib/notifs-app-id.sh against the shared stem -> app_id fixture that the Go helper also reads,
# plus the app.yaml readers: the id comes from `notifs_id`, never from the name, and a missing key is a refusal.
# shellcheck disable=SC1091,SC2154
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=../test/lib.sh
. "$here/../test/lib.sh"
# shellcheck source=../lib/notifs-app-id.sh
. "$here/../lib/notifs-app-id.sh"

t_init
fixture="$here/../../templates/go-react/internal/platform/testdata/notifs-app-ids.txt"
tab=$'\t'
vectors=0

while IFS= read -r line || [ -n "$line" ]; do
  case "$line" in '' | '#'*) continue ;; esac
  stem="${line%%"$tab"*}"
  want="${line#*"$tab"}"
  vectors=$((vectors + 1))
  rc=0
  got="$(notifs_app_id_from_stem "$stem")" || rc=$?
  if [ "$want" = REFUSED ]; then
    expect_eq "'$stem' is refused (rc)" "$rc" "1"
    expect_eq "'$stem' prints nothing when refused" "$got" ""
  else
    expect_eq "'$stem' maps to $want (rc)" "$rc" "0"
    expect_eq "'$stem' maps to $want" "$got" "$want"
    if [[ "$got" =~ $NOTIFS_APP_ID_RE ]]; then _pass; else _fail "'$stem' result matches the app_id rule"; fi
  fi
done < "$fixture"

if [ "$vectors" -ge 8 ]; then _pass; else _fail "the fixture holds at least 8 vectors (read $vectors)"; fi
expect_eq "birthdays vector exists" "$(grep -c '^birthdays	apps_birthdays$' "$fixture")" "1"
expect_eq "my_app vector exists" "$(grep -c '^my_app	apps_my_app$' "$fixture")" "1"
expect_eq "a hyphenated name is not a stem" "$(grep -c '^my-app	REFUSED$' "$fixture")" "1"

rc=0
notifs_app_id_from_stem "" > /dev/null || rc=$?
expect_eq "an empty stem is refused" "$rc" "1"
rc=0
notifs_app_id_from_stem > /dev/null || rc=$?
expect_eq "no argument is refused" "$rc" "1"

# The id is read from app.yaml's notifs_id; the name never contributes.
y="$T_TMP/app.yaml"
printf 'name: foo-bar\nnotifs_id: abc1234567\n' > "$y"
expect_eq "name differs from the stem: the stem wins" "$(notifs_app_id "$y")" "apps_abc1234567"
expect_eq "notifs_stem prints the stem" "$(notifs_stem "$y")" "abc1234567"

printf 'name: foo-bar\nnotifs: true\n' > "$y"
rc=0
got="$(notifs_app_id "$y")" || rc=$?
expect_eq "no notifs_id is refused, never the name (rc)" "$rc" "1"
expect_eq "no notifs_id prints nothing" "$got" ""

printf 'name: foo-bar\nnotifs_id: Bad-Id\n' > "$y"
rc=0
notifs_app_id "$y" > /dev/null || rc=$?
expect_eq "an invalid notifs_id is refused" "$rc" "1"

printf 'name: foo-bar\nnotifs_id: ""\n' > "$y"
rc=0
notifs_app_id "$y" > /dev/null || rc=$?
expect_eq "an empty notifs_id is refused" "$rc" "1"

printf 'name: [unterminated\n' > "$y"
rc=0
notifs_app_id "$y" > /dev/null || rc=$?
expect_eq "an unparsable app.yaml is refused" "$rc" "1"

rc=0
notifs_app_id "$T_TMP/missing.yaml" > /dev/null || rc=$?
expect_eq "a missing file is refused" "$rc" "1"
rc=0
notifs_app_id "" > /dev/null || rc=$?
expect_eq "an empty path is refused" "$rc" "1"

# No Go or shell code derives an app_id from a name (hyphen to underscore) any more: the id is the notifs_id stem.
# Covers code and test fakes in platform/, apps/ and templates/ (this file is excluded: it spells the patterns).
repo_root="$here/../.."
derive_re='ReplaceAll\([A-Za-z.]*[nN]ame, "-", "_"\)|apps_\$\{[A-Za-z_]*//-/_\}|apps_"\+strings\.ReplaceAll|NotifsAppID\([A-Za-z.]*[nN]ame\)'
hits="$(grep -rlE --include='*.go' --include='*.sh' --exclude=test_notifs_app_id.sh -- "$derive_re" "$repo_root/platform" "$repo_root/apps" "$repo_root/templates" | tr '\n' ' ')"
expect_eq "no code or test fake derives an app_id from an app name" "$hits" ""

t_finish
