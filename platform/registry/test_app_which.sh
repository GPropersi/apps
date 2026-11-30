#!/usr/bin/env bash
# Tests for app-which.sh: registry fixtures in a scratch root, no docker or ssh.
# SC1091: lib.sh is sourced by relative path. SC2154: rc and out are set by run_cmd from lib.sh.
# shellcheck disable=SC1091,SC2154
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=../test/lib.sh
. "$here/../test/lib.sh"
script="$here/app-which.sh"

t_init

# make_app <root> <name> <notifs_id> [extra yaml line ...]
make_app() {
  local root="$1" name="$2" stem="$3" dir
  shift 3
  dir="$root/apps/$name"
  mkdir -p "$dir"
  {
    echo "schema_version: 1"
    echo "name: $name"
    echo "owner: family"
    echo "purpose: Fixture app"
    echo "template: go-react"
    echo "memory_cap: 64m"
    echo "port: 8080"
    echo "notifs: true"
    echo "notifs_id: $stem"
    for line in "$@"; do echo "$line"; done
  } > "$dir/app.yaml"
}

root="$T_TMP/root"
make_app "$root" foo a0b0c0d0e0 "display_name: Foo Tool"
make_app "$root" foo-bar k1m2n3p4q5 "display_name: Foo Bar"
make_app "$root" renamed z9y8x7w6v5 "hostname: web" "previous_names:" "  - oldname"
make_app "$root" twin-a t1t2t3t4t5 "display_name: Same Name"
make_app "$root" twin-b u1u2u3u4u5 "display_name: Same Name"

which() { run_cmd bash "$script" --root "$root" "$@"; }
name_of() { grep -E '^name: ' <<<"$out" | head -n 1; }

# Every input kind resolves to the right app.
declare -A cases=(
  ["foo"]="foo"
  ["foo-bar"]="foo-bar"
  ["oldname"]="renamed"
  ["renamed"]="renamed"
  ["FOO TOOL"]="foo"
  ["foo bar"]="foo-bar"
  ["a0b0c0d0e0"]="foo"
  ["apps_a0b0c0d0e0"]="foo"
  ["apps_a0b0c0d0e0-h4sh-alerts"]="foo"
  ["apps_a0b0c0d0e0-broadcast"]="foo"
  ["apps_a0b0c0d0e0_dest1"]="foo"
  ["/v1/heartbeats/apps_a0b0c0d0e0/nightly"]="foo"
  ["app-foo"]="foo"
  ["foo.example.test"]="foo"
  ["foo-bar.example.test"]="foo-bar"
  ["foo_bar"]="foo-bar"
  ["app-foo-bar"]="foo-bar"
  ["web"]="renamed"
  ["web.example.test"]="renamed"
  ["apps_k1m2n3p4q5-h4sh-reminders"]="foo-bar"
)
for q in "${!cases[@]}"; do
  which "$q"
  expect_rc "resolves: $q" 0
  expect_eq "resolves to the right app: $q" "$(name_of)" "name: ${cases[$q]}"
done

# A block names every field.
which oldname
expect_out_has "block: display name" "display_name: renamed"
expect_out_has "block: app_id" "app_id: apps_z9y8x7w6v5"
expect_out_has "block: hostname" "hostname: web"
expect_out_has "block: previous names" "previous_names: oldname"
expect_out_has "block: app.yaml path" "app.yaml: apps/renamed/app.yaml"
which foo
expect_out_has "block: no previous names prints -" "previous_names: -"
expect_eq "exactly one block" "$(grep -c '^name: ' <<<"$out")" "1"

# Exact token match: a prefix or a substring never matches.
for q in fo foo- foo-ba oo apps_a0b0c0d0e apps_a0b0c0d0e0x apps_a0b0c0d0e0-x oldnam /v1/heartbeats/apps_a0b0c0d0e/x; do
  which "$q"
  expect_rc "no match for the fragment: $q" 1
  expect_out_has "no match message: $q" "no app matches $q"
done

# Unknown input.
which nothing-here
expect_rc "unknown input" 1
expect_out_has "unknown input message" "no app matches nothing-here"

# Two apps with the same display name: ambiguous, both listed.
which "same name"
expect_rc "same display name is ambiguous" 2
expect_out_has "ambiguous lists the first" "name: twin-a"
expect_out_has "ambiguous lists the second" "name: twin-b"
expect_out_has "ambiguous says so" "ambiguous"

# An exact app_id beats the destination reading of another app's id (foo and foo_bar style stems).
amb_root="$T_TMP/amb-root"
make_app "$amb_root" first aaa
make_app "$amb_root" second aaa_bbb
run_cmd bash "$script" --root "$amb_root" apps_aaa_bbb
expect_rc "an exact app_id wins over a destination reading" 0
expect_eq "the exact app_id owner" "$(name_of)" "name: second"
run_cmd bash "$script" --root "$amb_root" apps_aaa_bbb_x
expect_rc "a destination name that two ids could own is ambiguous" 2

# An invalid app.yaml stops everything.
bad_root="$T_TMP/bad-root"
make_app "$bad_root" fine aaa
make_app "$bad_root" broken bbb "unknown_key: 1"
run_cmd bash "$script" --root "$bad_root" fine
if [ "$rc" -ne 0 ]; then _pass; else _fail "an invalid app.yaml exits non-zero" "rc=0"; fi
expect_out_has "the invalid file is named" "broken/app.yaml"
expect_out_lacks "no result printed for an invalid registry" "name: fine"

# Usage errors.
run_cmd bash "$script"
expect_rc "no query" 2
run_cmd bash "$script" --bogus
expect_rc "unknown option" 2
run_cmd bash "$script" a b
expect_rc "two queries" 2
run_cmd bash "$script" ""
expect_rc "an empty query" 2

t_finish
