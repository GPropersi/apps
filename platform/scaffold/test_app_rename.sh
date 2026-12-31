#!/usr/bin/env bash
# test-class: heavy
# Tests for app-rename.sh and `make app-rename` on a scratch git copy of the repo (the scripts, the validators, the real
# apps/birthdays and templates/go-react, the Makefile). Network and host tools are stubs that fail and log. Proves: a
# rename of a seeded copy of apps/birthdays rewrites exactly the name shapes (module path, imports, package identifier,
# web names, README title, test and doc references, hygiene-allow keys) and leaves domain words alone, keeps notifs_id and
# the resolved app_id byte-identical, records the old name in previous_names, and passes the repo lints that can run
# offline; every refusal leaves apps/ byte-identical with no temp leftovers; the default two-stage hostname and an
# explicit HOSTNAME behave as specified; the generated checklist has the required order and statements; a forced
# failure (git mv, sed, or a write after the move) leaves apps/ byte-identical; A to B to C keeps [A, B]; a sibling whose
# name shares the prefix is untouched; ambient OLD/NEW/HOSTNAME/DISPLAY_NAME are ignored; nothing offline is called.
# SC1091: sourced by relative path. SC2154: rc and out are set by run_cmd from lib.sh. SC2016: single-quoted text meant
# literally. SC2012: ls -A of directories this test created, only to compare listings.
# shellcheck disable=SC1091,SC2154,SC2016,SC2012
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=../test/lib.sh
. "$here/../test/lib.sh"
root="$(cd "$here/../.." && pwd)"
real_git="$(command -v git)"
real_sed="$(command -v sed)"
real_cp="$(command -v cp)"

t_init
export TMPDIR="$T_TMP/tmp"
mkdir -p "$TMPDIR"
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1

S="$T_TMP/repo"
mkdir -p "$S/platform/scaffold" "$S/platform/registry" "$S/platform/lib" "$S/platform/lint" "$S/templates/go-react" "$S/apps"
cp -- "$root/platform/scaffold/app-rename.sh" "$root/platform/scaffold/app-rehost.sh" "$root/platform/scaffold/RENAME-CHECKLIST.md.tmpl" "$S/platform/scaffold/"
cp -- "$root/platform/registry/validate-app-yaml.sh" "$root/platform/registry/check-unique-hosts.sh" "$root/platform/registry/reserved-names.txt" "$root/platform/registry/app-which.sh" "$S/platform/registry/"
cp -- "$root/platform/lib/yaml-subset.sh" "$root/platform/lib/notifs-app-id.sh" "$S/platform/lib/"
cp -- "$root/platform/lint/check-apps.sh" "$root/platform/lint/check-template-copies.sh" "$root/platform/lint/hygiene-allow.txt" "$S/platform/lint/"
cp -- "$root/Makefile" "$S/Makefile"
tar -C "$root/templates/go-react" --exclude=node_modules --exclude=./web/dist -cf - . | tar -C "$S/templates/go-react" -xf -
mkdir -p "$S/apps/birthdays"
tar -C "$root/apps/birthdays" --exclude=node_modules --exclude=./web/dist -cf - . | tar -C "$S/apps/birthdays" -xf -
# app-rename.sh rewrites the old name's shapes. The live app's web names are rebranded (not the app name), so seed the old
# brand into the fixture copy to keep the web-name rewrite covered whatever the app is currently called on screen.
"$real_sed" -i 's/^\(export const APP_NAME = \)".*";/\1"birthdays";/' "$S/apps/birthdays/web/src/appName.ts"
"$real_sed" -i 's|<title>[^<]*</title>|<title>birthdays</title>|' "$S/apps/birthdays/web/index.html"
"$real_sed" -i -e 's|^\(  "name": "\)[^"]*|\1birthdays|' -e 's|^\(  "short_name": "\)[^"]*|\1birthdays|' "$S/apps/birthdays/web/public/manifest.webmanifest"
# Pin the registry values the assertions below assume (served at its own name, display name Birthdays) so the live app's
# mutable hostname and display_name cannot change this test; the existing-hostname path is covered by gamma.
"$real_sed" -i -e '/^hostname:/d' -e 's/^display_name: .*/display_name: Birthdays/' "$S/apps/birthdays/app.yaml"
printf 'apps\n' > "$S/apps/README.md"
rename="$S/platform/scaffold/app-rename.sh"

mkapp() { # <name> [extra yaml lines...]
  local n="$1"
  shift
  mkdir -p "$S/apps/$n"
  {
    printf 'schema_version: 1\nname: %s\nowner: gpropersi\npurpose: Test app %s\ntemplate: go-react\nmemory_cap: 64m\nport: 8080\nnotifs_id: %s\n' "$n" "$n" "id${n//-/}zz"
    if [ $# -gt 0 ]; then printf '%s\n' "$@"; fi
  } > "$S/apps/$n/app.yaml"
}
mkapp alpha '# keep this comment' 'health_path: /healthz'
mkapp beta 'hostname: bhost' 'notifs: true'
mkapp gamma 'hostname: old-gamma' '# trailing comment'
mkapp zeta 'previous_names:' '  - zold'
mkapp foo
mkapp foo-bar
printf 'see apps/foo/x and apps/foo-bar/x and APP=foo and APP=foo-bar\n' > "$S/apps/foo/NOTES.md"
printf 'see apps/foo/x and apps/foo-bar/x and APP=foo and APP=foo-bar\n' > "$S/apps/foo-bar/NOTES.md"

# Network and host tools must never be called; git, sed and cp are shims that fail on request and otherwise run the real tool.
for tool in ssh curl wget nc docker platform scp rsync; do t_stub "$tool" 97; done
{
  printf '#!/usr/bin/env bash\n'
  printf 'if [ -n "${FAIL_GIT_MV-}" ]; then for a in "$@"; do [ "$a" != mv ] || exit 1; done; fi\n'
  printf 'exec %q "$@"\n' "$real_git"
} > "$STUB_BIN/git"
{
  printf '#!/usr/bin/env bash\n'
  printf '[ -z "${FAIL_SED-}" ] || exit 1\n'
  printf 'exec %q "$@"\n' "$real_sed"
} > "$STUB_BIN/sed"
{
  printf '#!/usr/bin/env bash\n'
  # Fails the write of every staged file after the first FAIL_CP_AFTER ones (so earlier files are already rewritten and the
  # rollback has real work); copies from the backup directory (the rollback) always succeed.
  printf '%s\n' 'if [ -n "${FAIL_CP_PREFIX-}" ]; then last="${!#}"; prev="${@: -2:1}"; case "$last" in "$FAIL_CP_PREFIX"*) case "$prev" in */stage/*) n="$(cat "$T_TMP/cpn" 2>/dev/null || echo 0)"; n=$((n + 1)); echo "$n" > "$T_TMP/cpn"; [ "$n" -le "${FAIL_CP_AFTER:-0}" ] || exit 1 ;; *) ;; esac ;; *) ;; esac; fi'
  printf 'exec %q "$@"\n' "$real_cp"
} > "$STUB_BIN/cp"
chmod +x "$STUB_BIN/git" "$STUB_BIN/sed" "$STUB_BIN/cp"

"$real_git" -C "$S" init -q
"$real_git" -C "$S" add -A

snap() { find "$S/apps" "$S/platform/lint/hygiene-allow.txt" -type f -print0 | LC_ALL=C sort -z | xargs -0 -r md5sum | md5sum; }
leftovers() { ls -A "$TMPDIR" | tr '\n' ' '; }
flat() { sed -n "s/^$2: //p" "$S/apps/$1/app.yaml" | head -n 1; }

refuse() { # <label> <want rc> <text> <args...>
  local label="$1" want_rc="$2" text="$3" before
  shift 3
  before="$(snap)"
  run_cmd "$rename" "$@"
  expect_rc "$label: exit status" "$want_rc"
  expect_out_has "$label: message" "$text"
  expect_eq "$label: apps/ byte-identical" "$(snap)" "$before"
  expect_eq "$label: no temp leftovers" "$(leftovers)" ""
}

# ---- refusals ----
refuse "missing old" 1 "unknown app 'nope'" nope fresh
refuse "existing new" 1 "apps/beta/ already exists" alpha beta
refuse "new equals old" 1 "equals OLD" alpha alpha
refuse "reserved name" 1 "reserved" alpha redis
refuse "reserved -test suffix" 1 "name ends in -test (reserved for test instances)" alpha fresh-test
refuse "27-character name" 1 "name over 26 characters" alpha abcdefghijklmnopqrstuvwxyza
refuse "invalid name (uppercase)" 1 "must match" alpha Fresh
refuse "invalid name (underscore)" 1 "must match" alpha fresh_name
refuse "invalid name (path)" 1 "must match" alpha ../x
refuse "invalid old (path)" 1 "must match" ../alpha fresh
refuse "a previous name of another app" 1 "is a previous name of 'zeta'" alpha zold
refuse "default hostname equals the old address" 1 "pass HOSTNAME=<other label>" gamma old-gamma
refuse "explicit hostname equals the old address" 1 "address apps/gamma serves at" gamma delta --hostname old-gamma
refuse "explicit hostname equals the old name" 1 "address apps/alpha serves at" alpha delta --hostname alpha
refuse "reserved hostname" 1 "is reserved" alpha delta --hostname status
refuse "hostname of another app" 1 "also claimed by app 'beta'" alpha delta --hostname bhost
refuse "new equals another app's hostname" 1 "'bhost' is also claimed by app 'beta'" alpha bhost
refuse "name of another app as the hostname" 1 "also claimed by app 'beta'" alpha delta --hostname beta
refuse "invalid hostname" 1 "must match" alpha delta --hostname A.b
refuse "display name with a hash" 1 "app-rename: refused:" alpha delta --display-name 'Chores #1'
refuse "display name too long" 1 "display_name" alpha delta --display-name "$(printf 'x%.0s' {1..61})"
refuse "display name with a quote" 1 "display_name" alpha delta --display-name 'say "hi"'
refuse "missing new" 2 "NEW is required" alpha
refuse "missing old and new" 2 "OLD is required"
refuse "unknown flag" 2 "unknown argument" alpha delta --bogus
refuse "hostname without value" 2 "needs a value" alpha delta --hostname ''

# ---- make: ambient environment is ignored, only command-line values count ----
before="$(snap)"
run_cmd make -C "$S" app-rename
expect_rc "make app-rename without args" 2
expect_out_has "make app-rename without args: usage" "usage: make app-rename OLD=<name> NEW=<name>"
run_cmd env OLD=alpha NEW=fresh make -C "$S" app-rename
expect_rc "ambient OLD and NEW are ignored" 2
run_cmd env NEW=fresh make -C "$S" app-rename OLD=alpha
expect_rc "ambient NEW with OLD on the command line is ignored" 2
run_cmd make -C "$S" -n app-rename OLD=alpha NEW=fresh
expect_rc "make -n app-rename" 0
expect_out_has "make -n app-rename: calls the script" "platform/scaffold/app-rename.sh"
expect_eq "make: apps/ unchanged so far" "$(snap)" "$before"

# ---- forced failures leave apps/ byte-identical ----
before="$(snap)"
run_cmd env FAIL_GIT_MV=1 "$rename" alpha delta
expect_rc "failing git mv: exit status" 1
expect_out_has "failing git mv: message" "moving apps/alpha to apps/delta failed"
expect_eq "failing git mv: apps/ byte-identical" "$(snap)" "$before"
expect_eq "failing git mv: no temp leftovers" "$(leftovers)" ""
run_cmd env FAIL_SED=1 "$rename" birthdays bdays
expect_rc "failing sed: exit status" 1
expect_eq "failing sed: apps/ byte-identical" "$(snap)" "$before"
expect_eq "failing sed: no temp leftovers" "$(leftovers)" ""
rm -f "$T_TMP/cpn"
run_cmd env FAIL_CP_PREFIX="$S/apps/bdays/" FAIL_CP_AFTER=3 "$rename" birthdays bdays
expect_rc "failing write after the move: exit status" 1
expect_eq "failing write after the move: three files had already been rewritten" "$(cat "$T_TMP/cpn")" "4"
expect_out_lacks "failing write after the move: the rollback completed" "ROLLBACK INCOMPLETE"
expect_out_has "failing write after the move: rolled back" "rolled back"
expect_eq "failing write after the move: apps/ byte-identical" "$(snap)" "$before"
expect_eq "failing write after the move: no temp leftovers" "$(leftovers)" ""
expect_eq "failing write after the move: the index is back on the old path" "$("$real_git" -C "$S" ls-files apps/bdays | wc -l | tr -d ' ')" "0"
expect_eq "failing write after the move: the old path is tracked again" "$("$real_git" -C "$S" ls-files apps/birthdays/app.yaml)" "apps/birthdays/app.yaml"

# ---- happy path: a seeded copy of apps/birthdays ----
domain_count() { grep -rIc "INSERT INTO birthdays" "$S/apps/$1/test_image.sh"; }
domain_before="$(domain_count birthdays)"
sql_before="$(grep -c birthdays "$S/apps/birthdays/sql/queries.sql")"
msgs_before="$(grep -c too_many_birthdays "$S/apps/birthdays/web/src/messages.ts")"
idvec_before="$(md5sum < "$S/apps/birthdays/internal/platform/testdata/notifs-app-ids.txt")"
notifs_before="$(flat birthdays notifs_id)"
appid_before="$(bash -c ". '$S/platform/lib/notifs-app-id.sh'; notifs_app_id '$notifs_before'" 2>&1)"
# A base commit holding the app under its old name, for the notifs_id lineage lint after the rename.
B="$T_TMP/lineage"
mkdir -p "$B/apps/birthdays"
tar -C "$S/apps/birthdays" -cf - . | tar -C "$B/apps/birthdays" -xf -
"$real_git" -C "$B" init -q
"$real_git" -C "$B" add -A
"$real_git" -C "$B" -c user.name=t -c user.email=t@example.test commit -q -m base
t_reset_calls
run_cmd "$rename" birthdays bdays
expect_rc "birthdays to bdays: exit status" 0
expect_eq "old directory gone" "$([ -e "$S/apps/birthdays" ] && echo present || echo gone)" "gone"
expect_file "new directory" "$S/apps/bdays/app.yaml"
checklist_out="$out"
expect_eq "name" "$(flat bdays name)" "bdays"
expect_eq "notifs_id byte-identical" "$(flat bdays notifs_id)" "$notifs_before"
expect_eq "app_id resolves identically" "$(bash -c ". '$S/platform/lib/notifs-app-id.sh'; notifs_app_id '$(flat bdays notifs_id)'" 2>&1)" "$appid_before"
expect_eq "previous_names holds the old name" "$(sed -n '/^previous_names:/,/^[a-z]/p' "$S/apps/bdays/app.yaml" | grep -c '^  - birthdays$')" "1"
expect_eq "display_name untouched" "$(flat bdays display_name)" "Birthdays"
expect_eq "served at the new name: no hostname line" "$(grep -c '^hostname:' "$S/apps/bdays/app.yaml")" "0"
expect_eq "go.mod module path" "$(head -n 1 "$S/apps/bdays/go.mod")" "module github.com/gpropersi/apps/apps/bdays"
expect_out_has_text "$(cat "$S/apps/bdays/appmeta.go")" "package app_bdays" "appmeta.go package identifier"
expect_out_has_text "$(cat "$S/apps/bdays/internal/app/run.go")" 'app_bdays "github.com/gpropersi/apps/apps/bdays"' "run.go import alias and path"
expect_out_has_text "$(cat "$S/apps/bdays/cmd/server/main.go")" '"github.com/gpropersi/apps/apps/bdays/internal/app"' "main.go import"
expect_out_has_text "$(cat "$S/apps/bdays/web/src/appName.ts")" 'APP_NAME = "bdays"' "appName.ts"
expect_out_has_text "$(cat "$S/apps/bdays/web/index.html")" "<title>bdays</title>" "index.html title"
expect_eq "manifest name" "$(sed -n 's/^  "name": //p' "$S/apps/bdays/web/public/manifest.webmanifest")" '"bdays",'
expect_eq "manifest short_name" "$(sed -n 's/^  "short_name": //p' "$S/apps/bdays/web/public/manifest.webmanifest")" '"bdays",'
expect_out_has_text "$(cat "$S/apps/bdays/web/package.json")" '"name": "bdays-web"' "package.json name"
expect_eq "package-lock names" "$(grep -c '"name": "bdays-web"' "$S/apps/bdays/web/package-lock.json")" "2"
expect_eq "README title" "$(head -n 1 "$S/apps/bdays/README.md")" "# bdays"
expect_out_has_text "$(cat "$S/apps/bdays/README.md")" 'make test-app APP=bdays' "README test command"
expect_out_has_text "$(cat "$S/platform/lint/hygiene-allow.txt")" "apps/bdays/internal/app/notify_test.go webhook-url" "hygiene-allow key"
left="$(grep -rIE -- "apps/birthdays|app_birthdays|APP=birthdays|birthdays-web|<title>birthdays|APP_NAME = \"birthdays\"|^name: birthdays" "$S/apps" "$S/platform/lint/hygiene-allow.txt" | tr '\n' ' ')"
expect_eq "no old name shape remains" "$left" ""
expect_eq "domain words untouched: test_image.sh table inserts" "$(domain_count bdays)" "$domain_before"
expect_eq "domain words untouched: queries.sql" "$(grep -c birthdays "$S/apps/bdays/sql/queries.sql")" "$sql_before"
expect_eq "domain words untouched: messages.ts" "$(grep -c too_many_birthdays "$S/apps/bdays/web/src/messages.ts")" "$msgs_before"
expect_eq "the notifs fixture vector is untouched (legacy stem)" "$(md5sum < "$S/apps/bdays/internal/platform/testdata/notifs-app-ids.txt")" "$idvec_before"
expect_eq "the only app.yaml line naming the old name is previous_names (notifs_id is dates)" "$(grep -n birthdays "$S/apps/bdays/app.yaml" | cut -d: -f2- | tr '\n' '|')" "  - birthdays|"
expect_eq "git sees the move (index has the new path, not the old)" "$("$real_git" -C "$S" ls-files apps/birthdays | wc -l | tr -d ' ')|$("$real_git" -C "$S" ls-files apps/bdays/app.yaml)" "0|apps/bdays/app.yaml"
expect_eq "no temp leftovers" "$(leftovers)" ""
"$real_git" -C "$S" add -A
run_cmd "$S/platform/registry/validate-app-yaml.sh" "$S"/apps/*/app.yaml
expect_rc "the registry validator passes over every app" 0
# The lints that read tracked files run on a scratch tree holding only the renamed app and the template (the other test
# apps here are bare app.yaml files with no Dockerfile or tests).
C="$T_TMP/contract"
mkdir -p "$C/apps/bdays" "$C/templates/go-react"
tar -C "$S/apps/bdays" -cf - . | tar -C "$C/apps/bdays" -xf -
tar -C "$S/templates/go-react" -cf - . | tar -C "$C/templates/go-react" -xf -
"$real_git" -C "$C" init -q
"$real_git" -C "$C" add -A
mkdir -p "$B/platform/lint" "$B/platform/lib"
cp -- "$root/platform/lint/check-notifs-ids.sh" "$B/platform/lint/"
cp -- "$root/platform/lib/notifs-app-id.sh" "$root/platform/lib/yaml-subset.sh" "$B/platform/lib/"
"$real_git" -C "$B" rm -rq --cached apps/birthdays
rm -rf "$B/apps/birthdays"
mkdir -p "$B/apps/bdays"
tar -C "$S/apps/bdays" -cf - . | tar -C "$B/apps/bdays" -xf -
"$real_git" -C "$B" add -A
run_cmd "$B/platform/lint/check-notifs-ids.sh" --root "$B" --base HEAD
expect_rc "the notifs_id lineage lint passes across the rename (same id, old name in previous_names)" 0
sed -i 's/^notifs_id: .*/notifs_id: changedid1/' "$B/apps/bdays/app.yaml"
"$real_git" -C "$B" add -A
run_cmd "$B/platform/lint/check-notifs-ids.sh" --root "$B" --base HEAD
expect_rc "the notifs_id lineage lint fails when the id changes across the rename" 1
run_cmd "$S/platform/lint/check-apps.sh" --root "$C"
expect_rc "the per-app contract check passes on the renamed app" 0
run_cmd "$S/platform/lint/check-template-copies.sh" --root "$C"
expect_rc "the helper copies check passes on the renamed app" 0
run_cmd "$S/platform/registry/app-which.sh" --root "$S" birthdays
expect_rc "app-which finds the renamed app by its old name" 0
expect_out_has "app-which: the new name" "bdays"
run_cmd "$S/platform/registry/app-which.sh" --root "$S" "apps_$notifs_before"
expect_rc "app-which finds it by app_id" 0
for tool in ssh curl wget nc docker platform scp rsync; do
  if grep -Eq "^$tool( |\$)" "$CALL_LOG"; then _fail "offline: $tool was called"; else _pass; fi
done

# ---- the checklist ----
out="$checklist_out"
expect_out_has "checklist: temp address while both are registered" "| Public address while both are registered | \`birthdays\` | \`bdays\` |"
expect_out_has "checklist: derived container" "app-bdays"
expect_out_has "checklist: derived database" "\`birthdays\` | \`bdays\`"
expect_out_has "checklist: the app_id is unchanged" "apps_$notifs_before"
expect_eq "checklist: sections in order" "$(printf '%s\n' "$checklist_out" | grep -E '^## [0-9]\.' | sed -E 's/^## ([0-9])\..*/\1/' | tr '\n' ' ')" "0 1 2 3 4 5 6 7 "
pos() { printf '%s\n' "$checklist_out" | grep -nF -- "$1" | head -n 1 | cut -d: -f1; }
ordered() { # <label> <fixed strings in the required order...>
  local label="$1" prev=0 cur s ok=1
  shift
  for s in "$@"; do
    cur="$(pos "$s")"
    if [ -z "$cur" ] || [ "$cur" -le "$prev" ]; then ok=0; echo "  order broken at: $s" >&2; fi
    prev="${cur:-$prev}"
  done
  if [ "$ok" -eq 1 ]; then _pass; else _fail "$label"; fi
}
ordered "checklist: backup gate, host section, merge, cut-over, destructive, follow-up, record" \
  "## 0. Backup gate" "## 1. Repo" "## 2. Host, additive" "## 3. Merge" "## 4. Cut-over" "## 5. DESTRUCTIVE" "## 6. Follow-up" "## 7. Record"
ordered "checklist: rehearsal and key copy before the merge" "platform new-db bdays" "Rehearsal copy" "Copy \`birthdays\`'s installed notifications key set" "Merge the PR"
ordered "checklist: final copy order" "Rehearsal copy" "Stop \`birthdays\`" "final copy" "Verify row counts" "verify traffic and jobs on" "Only after \`birthdays\` is stopped, run" "make host-app-rm"
expect_out_has "checklist: the four key files" "\`notifs-key\`, \`notifs-access-client-id\`"
expect_out_has "checklist: key copy keeps mode 0440" "keeping mode 0440"
expect_out_has "checklist: no exchange before the merge" "Do not run \`notifs-exchange.yml\` yet"
expect_out_has "checklist: exchange supersedes the old key" "supersedes the app's previous keys"
expect_out_has "checklist: no CI redeploy or rollback" "can no longer redeploy or roll back"
expect_out_has "checklist: both names register jobs" "registers scheduled jobs for both names"
expect_out_has "checklist: expected down alert" "expected \"birthdays down\""
expect_out_has "checklist: no longer registered alert" "no longer registered (was down)"
expect_out_has "checklist: final copy replaces the rehearsal" "replaces the section 2 rehearsal data"
expect_out_has "checklist: section 5 gated on the verification" "Do this only after the section 4 verification passed"
expect_out_has "checklist: the final copy overwrites only the new app's data" "overwrites only \`bdays\`'s data"
expect_out_has "checklist: only copy" "leaves \`bdays\`'s data as the only copy"
expect_out_has "checklist: every destructive step is irreversible" "every step is irreversible"
expect_out_has "checklist: follow-up command" 'make app-rehost APP=bdays HOSTNAME=birthdays'
expect_out_has "checklist: Access exception reminder" "Cloudflare Access exception or explicit DNS record for \`birthdays\`"
sec5_start="$(pos '## 5. DESTRUCTIVE')"
sec6_start="$(pos '## 6. Follow-up')"
outside5="$(printf '%s\n' "$checklist_out" | awk -v a="$sec5_start" -v b="$sec6_start" 'NR < a || NR >= b' | grep -ciE 'host-app-rm|rm -rf|DROP |docker rm|volume rm|delete the old' || true)"
expect_eq "checklist: no destructive command outside section 5" "$outside5" "0"
expect_eq "checklist: no hub deprovision or new-identity step" "$(printf '%s\n' "$checklist_out" | grep -ciE 'deprovision|new identity|new notifs_id|new app_id' || true)" "0"
expect_eq "checklist: no unfilled placeholder" "$(printf '%s\n' "$checklist_out" | grep -c '@[A-Z_]*@' || true)" "0"

# ---- the follow-up really works: once the old app is gone, rehost puts the old address back ----
run_cmd "$S/platform/scaffold/app-rehost.sh" bdays --hostname birthdays
expect_rc "follow-up: app-rehost to the old address (an own previous name) is accepted" 0
expect_eq "follow-up: the hostname line" "$(flat bdays hostname)" "birthdays"

# ---- A to B to C ----
run_cmd "$rename" alpha alpha2
expect_rc "A to B" 0
run_cmd "$rename" alpha2 alpha3
expect_rc "B to C" 0
expect_eq "previous_names is [A, B]" "$(sed -n '/^previous_names:/,/^[a-z]/p' "$S/apps/alpha3/app.yaml" | grep '^  - ' | tr -d ' \n')" "-alpha-alpha2"
for q in alpha alpha2 alpha3; do
  run_cmd "$S/platform/registry/app-which.sh" --root "$S" "$q"
  expect_rc "app-which finds $q after two renames" 0
  expect_out_has "app-which $q: the current name" "alpha3"
done
refuse "back to an own previous name" 1 "is a previous name of 'alpha3'" alpha3 alpha

# ---- two-stage hostname: an existing hostname line is replaced by the served-at-name default; the checklist restores it ----
cp -- "$S/apps/gamma/app.yaml" "$T_TMP/gamma.orig"
run_cmd "$rename" gamma delta
expect_rc "gamma to delta (default)" 0
expect_eq "default: the hostname line is gone (served at the new name)" "$(grep -c '^hostname:' "$S/apps/delta/app.yaml")" "0"
expect_out_has "default: the follow-up restores the old value" 'make app-rehost APP=delta HOSTNAME=old-gamma'
expect_eq "default: only name, previous_names and the hostname line changed" "$(diff "$T_TMP/gamma.orig" "$S/apps/delta/app.yaml" | grep -c '^[<>]')" "5"
expect_eq "default: the trailing comment is preserved" "$(tail -n 1 "$S/apps/delta/app.yaml")" "# trailing comment"
# The claim check, run over a registry that still holds the old app, passes for the new one.
mkdir -p "$T_TMP/claims"
cp -- "$T_TMP/gamma.orig" "$T_TMP/claims/old.yaml"
run_cmd "$S/platform/registry/check-unique-hosts.sh" "$T_TMP/claims/old.yaml" "$S/apps/delta/app.yaml"
expect_rc "claims of old and new never overlap" 0

# ---- explicit HOSTNAME and DISPLAY_NAME ----
run_cmd "$rename" beta beta2 --hostname fresh-host --display-name "Beta & Co."
expect_rc "explicit hostname and display name" 0
expect_eq "explicit: the hostname line" "$(flat beta2 hostname)" "fresh-host"
expect_eq "explicit: the display name is applied" "$(flat beta2 display_name)" "Beta & Co."
expect_eq "explicit: notifs setting kept" "$(flat beta2 notifs)" "true"
expect_eq "explicit: no follow-up section" "$(printf '%s\n' "$out" | grep -c '^## 6\.' || true)" "0"
expect_out_has "explicit: the final address is stated" "is the final public address"
expect_out_lacks "explicit: no rehost follow-up" "make app-rehost"
ordered_explicit="$(printf '%s\n' "$out" | grep -E '^## [0-9]\.' | sed -E 's/^## ([0-9])\..*/\1/' | tr '\n' ' ')"
expect_eq "explicit: sections 0-5 and 7" "$ordered_explicit" "0 1 2 3 4 5 7 "

# ---- HOSTNAME equal to NEW: the final address is the name itself ----
mkapp eps
run_cmd "$rename" eps eps2 --hostname eps2
expect_rc "HOSTNAME equal to NEW" 0
expect_eq "HOSTNAME equal to NEW: served at the name (no hostname line)" "$(grep -c '^hostname:' "$S/apps/eps2/app.yaml")" "0"
expect_out_lacks "HOSTNAME equal to NEW: no follow-up" "make app-rehost"

# ---- the sibling whose name shares the prefix is untouched ----
sib_before="$(find "$S/apps/foo-bar" -type f -print0 | LC_ALL=C sort -z | xargs -0 md5sum | md5sum)"
run_cmd "$rename" foo baz
expect_rc "foo to baz with a foo-bar sibling" 0
expect_eq "the foo-bar sibling is byte-identical" "$(find "$S/apps/foo-bar" -type f -print0 | LC_ALL=C sort -z | xargs -0 md5sum | md5sum)" "$sib_before"
expect_eq "references to foo are rewritten and foo-bar ones are not" "$(cat "$S/apps/baz/NOTES.md")" "see apps/baz/x and apps/foo-bar/x and APP=baz and APP=foo-bar"
run_cmd "$rename" foo-bar foo2
expect_rc "foo-bar to foo2" 0
expect_eq "references to foo-bar are rewritten" "$(cat "$S/apps/foo2/NOTES.md")" "see apps/foo/x and apps/foo2/x and APP=foo and APP=foo2"

# ---- make app-rename end to end (command-line values only) ----
run_cmd env OLD=zeta HOSTNAME=ambient DISPLAY_NAME=ambient make -C "$S" app-rename OLD=zeta NEW=zeta2
expect_rc "make app-rename with ambient HOSTNAME and DISPLAY_NAME"  0
expect_eq "ambient HOSTNAME ignored: served at the new name" "$(grep -c '^hostname:' "$S/apps/zeta2/app.yaml")" "0"
expect_eq "ambient DISPLAY_NAME ignored" "$(grep -c '^display_name:' "$S/apps/zeta2/app.yaml")" "0"
expect_eq "previous_names keeps the existing entry and gains the old name" "$(sed -n '/^previous_names:/,/^[a-z]/p' "$S/apps/zeta2/app.yaml" | grep '^  - ' | tr -d ' \n')" "-zold-zeta"
run_cmd make -C "$S" app-rename OLD=zeta2 NEW=zeta3 HOSTNAME=zhost DISPLAY_NAME="Zeta Three"
expect_rc "make app-rename with HOSTNAME and DISPLAY_NAME" 0
expect_eq "make: hostname" "$(flat zeta3 hostname)" "zhost"
expect_eq "make: display name" "$(flat zeta3 display_name)" "Zeta Three"

# ---- a go-htmx app (no web/) renames cleanly ----
# Seed apps/hxold from the real template with the placeholder replaced the way app-new.sh does it, then rename it.
mkdir -p "$S/apps/hxold" "$S/platform/jobs"
cp -- "$root/platform/jobs/go-env.sh" "$root/platform/jobs/GO_VERSION" "$S/platform/jobs/"
tar -C "$root/templates/go-htmx" --exclude=node_modules -cf - . | tar -C "$S/apps/hxold" -xf -
hx_ph="tmpl""gohtmx"
while IFS= read -r -d '' f; do
  # Like app-new.sh: the module path and app.yaml take the name, the Go package identifier becomes app_<name>.
  if [ "${f##*/}" = app.yaml ]; then sed -i "s#$hx_ph#hxold#g" "$f"
  elif grep -Iq . -- "$f"; then sed -i -e "s#apps/$hx_ph#apps/hxold#g" -e "s#$hx_ph#app_hxold#g" "$f"; fi
done < <(find "$S/apps/hxold" -type f -print0)
if [ -d "$S/apps/hxold/web" ]; then _fail "a go-htmx app has no web/ directory"; else _pass; fi
expect_eq "the seeded go-htmx app carries no placeholder" "$(grep -rIl "$hx_ph" "$S/apps/hxold" | wc -l | tr -d ' ')" "0"
if [ -n "$(find "$S/apps/hxold" -name '*_templ.go' -print -quit)" ]; then _pass; else _fail "the seeded app has generated templ files"; fi
hx_mod_before="$(grep -rIl 'gpropersi/apps/apps/hxold' "$S/apps/hxold" --include='*.go' | wc -l | tr -d ' ')"
expect_eq "the seeded app's module path is in some .go files" "$(test "$hx_mod_before" -gt 0 && echo yes)" "yes"
"$real_git" -C "$S" add -A
run_cmd "$rename" hxold hxnew
expect_rc "go-htmx app renames (no web/)" 0
expect_eq "the old go-htmx app directory is gone" "$(test -d "$S/apps/hxold" && echo present || echo gone)" "gone"
expect_eq "no old module path or app_ identifier survives in the go-htmx app" "$(grep -rIlE 'apps/hxold|app_hxold' "$S/apps/hxnew" | wc -l | tr -d ' ')" "0"
expect_eq "the module path is rewritten in the same .go files" "$(grep -rIl 'gpropersi/apps/apps/hxnew' "$S/apps/hxnew" --include='*.go' | wc -l | tr -d ' ')" "$hx_mod_before"
expect_eq "go.mod names the new module" "$(sed -n 's/^module //p' "$S/apps/hxnew/go.mod")" "github.com/gpropersi/apps/apps/hxnew"
expect_eq "appmeta.go uses the new package identifier" "$(grep -c 'package app_hxnew' "$S/apps/hxnew/appmeta.go")" "1"
expect_eq "the *_templ.go files are byte-unchanged" "$(find "$S/apps/hxnew" -name '*_templ.go' -print0 | LC_ALL=C sort -z | xargs -0 md5sum | cut -d' ' -f1 | md5sum)" "$(find "$root/templates/go-htmx" -name '*_templ.go' -print0 | LC_ALL=C sort -z | xargs -0 md5sum | cut -d' ' -f1 | md5sum)"
expect_eq "the go-htmx app.yaml names the new app" "$(flat hxnew name)" "hxnew"
expect_eq "the go-htmx app.yaml records the old name" "$(sed -n '/^previous_names:/,/^[a-z]/p' "$S/apps/hxnew/app.yaml" | grep -c '^  - hxold$')" "1"
run_cmd "$S/apps/hxnew/test_templ.sh"
expect_rc "test_templ.sh stays green in the renamed go-htmx app" 0

# ---- the Python templates: fastapi-react and flask ----
# Seed apps from the real templates the way app-new.sh does (the project name and the lock's root package take the PEP 503
# normalised name, everything else the plain name), with a display name that is not the old name, then rename them.
seed_py() { # <template> <name> <placeholder>
  local pt="$1" n="$2" ph="$3" pn f
  pn="$(printf '%s' "$n" | tr '[:upper:]' '[:lower:]' | sed -E 's/[-_.]+/-/g')"
  mkdir -p "$S/apps/$n"
  tar -C "$root/templates/$pt" --exclude=node_modules --exclude=./web/dist --exclude=.venv --exclude=__pycache__ -cf - . | tar -C "$S/apps/$n" -xf -
  for f in pyproject.toml uv.lock; do sed -i "s#$ph#$pn#g" "$S/apps/$n/$f"; done
  while IFS= read -r -d '' f; do sed -i "s#$ph#$n#g" "$f"; done < <(grep -rIlZ -- "$ph" "$S/apps/$n")
  sed -i 's/^display_name: .*/display_name: Seeded Display/' "$S/apps/$n/app.yaml"
}
py_left() { # <dir> <old name> <old normalised name>: lines naming the old name anywhere but previous_names
  grep -rIn -e "$2" -e "$3" "$1" | grep -v -e 'app.yaml:[0-9]*:  - ' || true
}
seed_py flask 'py--old' "tmpl""flask"
seed_py fastapi-react pyreact "tmpl""fastapireact"
seed_py flask pyjwt "tmpl""flask"
"$real_git" -C "$S" add -A
lock_before="$(grep -c 'name = "pyjwt"' "$S/apps/pyjwt/uv.lock")"
fl_id_before="$(flat py--old notifs_id)"
run_cmd "$rename" py--old pynew
expect_rc "flask app with a double-hyphen name renames" 0
expect_eq "flask: the directory moved" "$(test -d "$S/apps/py--old" && echo present || echo gone)" "gone"
expect_eq "flask: pyproject name is the new name" "$(sed -n 's/^name = //p' "$S/apps/pynew/pyproject.toml" | head -n 1)" '"pynew"'
expect_eq "flask: lock root package is the new name" "$(grep -B1 -A2 '^name = "pynew"$' "$S/apps/pynew/uv.lock" | grep -c 'virtual = "\."')" "1"
expect_eq "flask: no old-name literal outside previous_names" "$(py_left "$S/apps/pynew" 'py--old' 'py-old')" ""
expect_eq "flask: the old name is in previous_names" "$(sed -n '/^previous_names:/,/^[a-z]/p' "$S/apps/pynew/app.yaml" | grep -c '^  - py--old$')" "1"
expect_eq "flask: notifs_id kept" "$(flat pynew notifs_id)" "$fl_id_before"
expect_eq "flask: display name untouched" "$(flat pynew display_name)" "Seeded Display"

run_cmd "$rename" pyreact py--new
expect_rc "fastapi-react app renames to a double-hyphen name" 0
expect_eq "fastapi-react: pyproject name is the normalised new name" "$(sed -n 's/^name = //p' "$S/apps/py--new/pyproject.toml" | head -n 1)" '"py-new"'
expect_eq "fastapi-react: lock root package is the normalised new name" "$(grep -B1 -A2 '^name = "py-new"$' "$S/apps/py--new/uv.lock" | grep -c 'virtual = "\."')" "1"
expect_eq "fastapi-react: no old-name literal outside previous_names" "$(py_left "$S/apps/py--new" 'pyreact' 'pyreact')" ""
expect_eq "fastapi-react: APP_NAME" "$(sed -n 's/^export const APP_NAME = //p' "$S/apps/py--new/web/src/appName.ts")" '"py--new";'
expect_eq "fastapi-react: page title" "$(sed -n 's#.*<title>\(.*\)</title>.*#\1#p' "$S/apps/py--new/web/index.html")" "py--new"
expect_eq "fastapi-react: web package name" "$(sed -n 's/^  "name": //p' "$S/apps/py--new/web/package.json")" '"py--new-web",'
expect_eq "fastapi-react: the test's heading literal follows the name" "$(grep -c 'toHaveTextContent("py--new")' "$S/apps/py--new/web/src/App.test.tsx")" "1"
expect_eq "fastapi-react: the lock's web package name" "$(grep -c '"name": "py--new-web"' "$S/apps/py--new/web/package-lock.json")" "2"

# A dependency that shares the old name is not the project: only the virtual root package is renamed.
run_cmd "$rename" pyjwt pykept
expect_rc "an app named like one of its dependencies renames" 0
expect_eq "dependency named like the old app: lock lines naming it, minus the root" "$(grep -c 'name = "pyjwt"' "$S/apps/pykept/uv.lock")" "$((lock_before - 1))"
expect_eq "dependency named like the old app: the root is the new name" "$(grep -B1 -A2 '^name = "pykept"$' "$S/apps/pykept/uv.lock" | grep -c 'virtual = "\."')" "1"

# A local virtualenv (its python is a symlink) and bytecode caches are neither staged nor lost by the move; a name that
# normalises to the same string (py--aa to py-aa) renames cleanly.
seed_py flask py--aa "tmpl""flask"
mkdir -p "$S/apps/py--aa/.venv/bin" "$S/apps/py--aa/app/__pycache__"
ln -s /usr/bin/env "$S/apps/py--aa/.venv/bin/python"
printf 'x' > "$S/apps/py--aa/app/__pycache__/x.pyc"
run_cmd "$rename" py--aa py-aa
expect_rc "a flask app with a .venv and __pycache__ renames" 0
expect_eq "the .venv and the bytecode cache moved with the directory" "$(test -L "$S/apps/py-aa/.venv/bin/python" && test -f "$S/apps/py-aa/app/__pycache__/x.pyc" && echo yes)" "yes"
expect_eq "same normalised name: pyproject name" "$(sed -n 's/^name = //p' "$S/apps/py-aa/pyproject.toml" | head -n 1)" '"py-aa"'
rm -r "$S/apps/py-aa"

# An unknown template is refused before anything is staged; so is a Python app that lost its lock.
mkapp zz
sed -i 's/^template: .*/template: nosuchtemplate/' "$S/apps/zz/app.yaml"
refuse "an unknown template" 1 "template 'nosuchtemplate' is not one of" zz zz2
mkapp nolock
sed -i 's/^template: .*/template: flask/' "$S/apps/nolock/app.yaml"
printf '[project]\nname = "nolock"\n' > "$S/apps/nolock/pyproject.toml"
refuse "a flask app without a uv.lock" 1 "has no uv.lock" nolock nolock2
mkapp badname
sed -i 's/^template: .*/template: flask/' "$S/apps/badname/app.yaml"
printf '[project]\nname = "something-else"\n' > "$S/apps/badname/pyproject.toml"
printf 'version = 1\n' > "$S/apps/badname/uv.lock"
refuse "a flask app whose project name is not the app's" 1 "does not hold exactly one project/root name" badname badname2
rm -r "$S/apps/zz" "$S/apps/nolock" "$S/apps/badname"

# ---- node-hono ----
# Seeded from the real template the way app-new.sh does (the placeholder becomes the name), then renamed. No docker.
nh_ph="tmpl""nodehono"
mkdir -p "$S/templates/node-hono" "$S/apps/nodeold"
tar -C "$root/templates/node-hono" --exclude=node_modules --exclude=./web/dist --exclude=./dist -cf - . | tar -C "$S/templates/node-hono" -xf -
tar -C "$root/templates/node-hono" --exclude=node_modules --exclude=./web/dist --exclude=./dist -cf - . | tar -C "$S/apps/nodeold" -xf -
while IFS= read -r -d '' f; do sed -i "s#$nh_ph#nodeold#g" "$f"; done < <(grep -rIlZ -- "$nh_ph" "$S/apps/nodeold")
sed -i 's/^display_name: .*/display_name: Seeded Display/' "$S/apps/nodeold/app.yaml"
# A dependency entry sharing the old name must stay as it is.
jq '.packages["node_modules/nodeold"] = {"version": "1.0.0"}' "$S/apps/nodeold/package-lock.json" > "$T_TMP/nl.json"
cp -- "$T_TMP/nl.json" "$S/apps/nodeold/package-lock.json"
cp -- "$S/apps/nodeold/package-lock.json" "$T_TMP/lock-root.before"
cp -- "$S/apps/nodeold/web/package-lock.json" "$T_TMP/lock-web.before"
"$real_git" -C "$S" add -A
nh_id_before="$(flat nodeold notifs_id)"
run_cmd "$rename" nodeold nodenew
expect_rc "node-hono app renames" 0
nd="$S/apps/nodenew"
expect_eq "node-hono: the directory moved" "$(test -d "$S/apps/nodeold" && echo present || echo gone)" "gone"
expect_eq "node-hono: no old-name literal outside previous_names (dependency entry aside)" "$(py_left "$nd" 'nodeold' 'nodeold' | grep -v 'package-lock.json:[0-9]*:    "node_modules/nodeold"' | tr '\n' ' ')" ""
expect_eq "node-hono: the old name is in previous_names" "$(sed -n '/^previous_names:/,/^[a-z]/p' "$nd/app.yaml" | grep -c '^  - nodeold$')" "1"
expect_eq "node-hono: notifs_id kept" "$(flat nodenew notifs_id)" "$nh_id_before"
expect_eq "node-hono: display name untouched" "$(flat nodenew display_name)" "Seeded Display"
expect_eq "node-hono: package.json name" "$(sed -n 's/^  "name": //p' "$nd/package.json")" '"nodenew",'
expect_eq "node-hono: web package.json name" "$(sed -n 's/^  "name": //p' "$nd/web/package.json")" '"nodenew-web",'
expect_eq "node-hono: APP_NAME" "$(sed -n 's/^export const APP_NAME = //p' "$nd/web/src/appName.ts")" '"nodenew";'
expect_eq "node-hono: page title" "$(sed -n 's#.*<title>\(.*\)</title>.*#\1#p' "$nd/web/index.html")" "nodenew"
expect_eq "node-hono: the test's heading literal follows the name" "$(grep -c 'toHaveTextContent("nodenew")' "$nd/web/src/App.test.tsx")" "1"
# Both locks parse as JSON, hold the new names in exactly the two name fields, and differ from the old lock nowhere else.
expect_eq "node-hono: lock names (top level and packages[\"\"])" "$(jq -r '[.name, .packages[""].name] | join(" ")' "$nd/package-lock.json")" "nodenew nodenew"
expect_eq "node-hono: web lock names (top level and packages[\"\"])" "$(jq -r '[.name, .packages[""].name] | join(" ")' "$nd/web/package-lock.json")" "nodenew-web nodenew-web"
expect_eq "node-hono: the lock differs only in its two name fields" "$(jq -S 'del(.name, .packages[""].name)' "$nd/package-lock.json" | md5sum)" "$(jq -S 'del(.name, .packages[""].name)' "$T_TMP/lock-root.before" | md5sum)"
expect_eq "node-hono: the web lock differs only in its two name fields" "$(jq -S 'del(.name, .packages[""].name)' "$nd/web/package-lock.json" | md5sum)" "$(jq -S 'del(.name, .packages[""].name)' "$T_TMP/lock-web.before" | md5sum)"
expect_eq "node-hono: the lock's line diff is exactly two lines" "$(diff "$T_TMP/lock-root.before" "$nd/package-lock.json" | grep -c '^>')" "2"
expect_eq "node-hono: the web lock's line diff is exactly two lines" "$(diff "$T_TMP/lock-web.before" "$nd/web/package-lock.json" | grep -c '^>')" "2"
expect_eq "node-hono: the dependency entry sharing the old name is untouched" "$(jq -r '.packages | has("node_modules/nodeold")' "$nd/package-lock.json")" "true"
# The renamed tree passes the Node pin lint and the helper-copy lint (a scratch root holding the templates and this app).
N="$T_TMP/nroot"
mkdir -p "$N/platform/lint" "$N/templates/go-react" "$N/templates/node-hono" "$N/apps/nodenew"
cp -- "$root/platform/lint/check-node.sh" "$root/platform/lint/check-template-copies.sh" "$N/platform/lint/"
tar -C "$S/templates/go-react" -cf - . | tar -C "$N/templates/go-react" -xf -
tar -C "$S/templates/node-hono" -cf - . | tar -C "$N/templates/node-hono" -xf -
tar -C "$nd" -cf - . | tar -C "$N/apps/nodenew" -xf -
"$real_git" -C "$N" init -q
"$real_git" -C "$N" add -A
run_cmd "$N/platform/lint/check-node.sh" --root "$N"
expect_rc "node-hono: check-node.sh passes on the renamed tree" 0
run_cmd "$N/platform/lint/check-template-copies.sh" --root "$N"
expect_rc "node-hono: check-template-copies.sh passes on the renamed tree" 0
rm -rf "$N" "$S/apps/nodenew" "$S/templates/node-hono"
"$real_git" -C "$S" add -A

# ---- offline, to the end ----
for tool in ssh curl wget nc docker platform scp rsync; do
  if grep -Eq "^$tool( |\$)" "$CALL_LOG"; then _fail "offline (final): $tool was called"; else _pass; fi
done
expect_eq "no temp leftovers at the end" "$(leftovers)" ""

t_finish
