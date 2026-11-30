#!/usr/bin/env bash
# test-class: heavy
# Tests for app-rehost.sh and `make app-rehost` on a scratch copy of the repo (the script, the registry validators, the
# Makefile). Network and host tools are stubs that fail and log. Proves: the happy path changes only the hostname: line
# (byte diff), adding and replacing; every refusal (unknown app, same hostname, reserved, another app's name or
# hostname, invalid label, own name) leaves apps/ byte-identical with no temp leftovers; the three post-merge notes are
# printed; a validator failure leaves app.yaml byte-identical; an ambient APP or HOSTNAME is ignored by make.
# SC1091: sourced by relative path. SC2154: rc and out are set by run_cmd from lib.sh. SC2012: ls -A of directories this
# test created, only to compare listings.
# shellcheck disable=SC1091,SC2154,SC2012,SC2016
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=../test/lib.sh
. "$here/../test/lib.sh"
root="$(cd "$here/../.." && pwd)"

t_init
export TMPDIR="$T_TMP/tmp"
mkdir -p "$TMPDIR"

S="$T_TMP/repo"
mkdir -p "$S/platform/scaffold" "$S/platform/registry" "$S/platform/lib" "$S/apps"
cp -- "$root/platform/scaffold/app-rehost.sh" "$S/platform/scaffold/"
cp -- "$root/platform/registry/validate-app-yaml.sh" "$root/platform/registry/check-unique-hosts.sh" "$root/platform/registry/reserved-names.txt" "$S/platform/registry/"
cp -- "$root/platform/lib/yaml-subset.sh" "$S/platform/lib/"
cp -- "$root/Makefile" "$S/Makefile"
rehost="$S/platform/scaffold/app-rehost.sh"

for tool in ssh curl wget nc docker platform scp rsync git; do t_stub "$tool" 97; done

mkapp() { # <name> [extra yaml lines...]
  local n="$1"
  shift
  mkdir -p "$S/apps/$n"
  {
    printf 'schema_version: 1\nname: %s\nowner: gpropersi\npurpose: Test app %s\ntemplate: go-react\nmemory_cap: 64m\nport: 8080\n' "$n" "$n"
    if [ $# -gt 0 ]; then printf '%s\n' "$@"; fi
  } > "$S/apps/$n/app.yaml"
}
mkapp alpha '# keep this comment' 'health_path: /healthz'
mkapp beta 'hostname: bhost' 'notifs: true'
mkapp gamma 'hostname: old-gamma' '# trailing comment'
printf 'apps\n' > "$S/apps/README.md"

snap() { find "$S/apps" -type f -print0 | LC_ALL=C sort -z | xargs -0 -r md5sum | md5sum; }
leftovers() { find "$S/apps" -name '.app.yaml.rehost.*' | tr '\n' ' '; }

refuse() { # <label> <want rc> <text> <args...>
  local label="$1" want_rc="$2" text="$3" before
  shift 3
  before="$(snap)"
  run_cmd "$rehost" "$@"
  expect_rc "$label: exit status" "$want_rc"
  expect_out_has "$label: message" "$text"
  expect_eq "$label: apps/ byte-identical" "$(snap)" "$before"
  expect_eq "$label: no temp leftovers" "$(leftovers)" ""
}

# ---- refusals ----
refuse "unknown app" 1 "unknown app 'nope'" nope --hostname fresh
refuse "same hostname (explicit)" 1 "already the public hostname" beta --hostname bhost
refuse "same hostname (implicit: the name)" 1 "already the public hostname" alpha --hostname alpha
refuse "reserved label" 1 "is reserved" alpha --hostname redis
refuse "reserved label status" 1 "is reserved" alpha --hostname status
refuse "another app's name" 1 "also claimed by app 'beta'" alpha --hostname beta
refuse "another app's hostname" 1 "also claimed by app 'beta'" alpha --hostname bhost
mkapp quoted 'hostname: "qhost"'
refuse "quoted value is the same hostname" 1 "already the public hostname" quoted --hostname qhost
mkapp dup 'hostname: one' 'hostname: two'
refuse "two hostname lines" 1 "has 2 hostname: lines" dup --hostname three
mkdir -p "$S/apps/linked"
ln -s ../alpha/app.yaml "$S/apps/linked/app.yaml"
refuse "symlinked app.yaml" 1 "unknown app 'linked'" linked --hostname lnk
rm -r "$S/apps/linked" "$S/apps/dup"
refuse "hostname equal to the own name while a hostname is set" 1 "equals name" gamma --hostname gamma
refuse "uppercase label" 1 "must match" alpha --hostname Fresh
refuse "dotted label" 1 "must match" alpha --hostname a.b
refuse "path in the label" 1 "must match" alpha --hostname ../x
refuse "one-letter label" 1 "must match" alpha --hostname a
refuse "sed syntax in the label" 1 "must match" alpha --hostname 'a/b'
refuse "path in the app" 1 "must match" ../alpha --hostname fresh
refuse "missing hostname" 2 "--hostname" alpha
refuse "missing app" 2 "APP is required" --hostname fresh
refuse "unknown flag" 2 "unknown argument" alpha --bogus

# ---- happy path: add a hostname line ----
cp -- "$S/apps/alpha/app.yaml" "$T_TMP/alpha.orig"
run_cmd "$rehost" alpha --hostname tasks
expect_rc "add: exit status" 0
expect_out_has "add: note 1, route rewrite and old address stops answering" "old address (alpha) stops answering"
expect_out_has "add: note 1, route rewrite" "next deploy rewrites the route"
expect_out_has "add: note 2, Access exception or DNS record" "Cloudflare Access exception or explicit DNS record for the new host 'tasks'"
expect_out_has "add: note 3, bookmarks and setup links" "Bookmarks and saved setup links"
expect_eq "add: only a hostname line was added" "$(diff "$T_TMP/alpha.orig" "$S/apps/alpha/app.yaml" | grep -c '^[<>]')" "1"
expect_eq "add: the added line" "$(diff "$T_TMP/alpha.orig" "$S/apps/alpha/app.yaml" | sed -n 's/^> //p')" "hostname: tasks"
expect_eq "add: no temp leftovers" "$(leftovers)" ""

# ---- happy path: replace, every other byte preserved ----
cp -- "$S/apps/gamma/app.yaml" "$T_TMP/gamma.orig"
run_cmd "$rehost" gamma --hostname new-gamma
expect_rc "replace: exit status" 0
expect_eq "replace: old line gone, new line present" "$(diff "$T_TMP/gamma.orig" "$S/apps/gamma/app.yaml" | grep '^[<>]' | tr '\n' '|')" "< hostname: old-gamma|> hostname: new-gamma|"
sed 's/^hostname: .*/hostname: X/' "$T_TMP/gamma.orig" > "$T_TMP/gamma.norm.orig"
sed 's/^hostname: .*/hostname: X/' "$S/apps/gamma/app.yaml" > "$T_TMP/gamma.norm.new"
if cmp -s -- "$T_TMP/gamma.norm.orig" "$T_TMP/gamma.norm.new"; then _pass; else _fail "replace: every byte but the hostname line is preserved"; fi
expect_eq "replace: file mode kept" "$(stat -c %a "$S/apps/gamma/app.yaml")" "$(stat -c %a "$T_TMP/gamma.orig")"
# Free again after a rehost: the old hostname can be claimed by another app.
run_cmd "$rehost" alpha --hostname old-gamma
expect_rc "the old hostname is free after the move" 0

# ---- previous_names: another app's old name stays reserved as a hostname; the app itself may take it again ----
mkapp zeta 'previous_names:' '  - zold'
refuse "another app's previous name" 1 "'zold' is a previous name of app 'zeta'" alpha --hostname zold
run_cmd "$rehost" zeta --hostname zold
expect_rc "an app may serve at its own previous name" 0
expect_eq "own previous name: the hostname line" "$(sed -n 's/^hostname: //p' "$S/apps/zeta/app.yaml")" "zold"
rm -r "$S/apps/zeta"

# ---- a file without a trailing newline gets one before the new line ----
mkapp delta
printf 'health_path: /healthz' >>"$S/apps/delta/app.yaml"
run_cmd "$rehost" delta --hostname dhost
expect_eq "no trailing newline: the hostname is the last line" "$(tail -n 1 "$S/apps/delta/app.yaml")" "hostname: dhost"
rm -r "$S/apps/delta"

# ---- a validator failure leaves app.yaml byte-identical ----
cp -- "$S/platform/registry/validate-app-yaml.sh" "$T_TMP/validate.real"
printf '#!/usr/bin/env bash\necho "stub: $1: forced failure"\nexit 1\n' > "$S/platform/registry/validate-app-yaml.sh"
chmod +x "$S/platform/registry/validate-app-yaml.sh"
before="$(snap)"
run_cmd "$rehost" beta --hostname other-host
expect_rc "stubbed validator failure: exit status" 1
expect_out_has "stubbed validator failure: message" "forced failure"
expect_out_has "stubbed validator failure: temp path hidden" "apps/beta/app.yaml"
expect_eq "stubbed validator failure: apps/ byte-identical" "$(snap)" "$before"
expect_eq "stubbed validator failure: no temp leftovers" "$(leftovers)" ""
cp -- "$T_TMP/validate.real" "$S/platform/registry/validate-app-yaml.sh"
chmod +x "$S/platform/registry/validate-app-yaml.sh"

# ---- offline ----
for tool in ssh curl wget nc docker platform scp rsync git; do
  if grep -Eq "^$tool( |\$)" "$CALL_LOG"; then _fail "offline: $tool was called"; else _pass; fi
done

# ---- make app-rehost ----
before="$(snap)"
run_cmd make -C "$S" -n app-rehost APP=beta HOSTNAME=viamake
expect_rc "make -n app-rehost" 0
expect_out_has "make -n app-rehost: calls the script" "platform/scaffold/app-rehost.sh"
expect_eq "make -n app-rehost: apps/ unchanged" "$(snap)" "$before"
run_cmd make -C "$S" app-rehost
expect_rc "make app-rehost without args" 2
expect_out_has "make app-rehost without args: usage" "usage: make app-rehost APP=<name> HOSTNAME=<label>"
run_cmd env APP=beta HOSTNAME=ambient make -C "$S" app-rehost
expect_rc "ambient APP and HOSTNAME are ignored" 2
expect_eq "ambient APP and HOSTNAME: apps/ unchanged" "$(snap)" "$before"
run_cmd env HOSTNAME=ambient make -C "$S" app-rehost APP=beta
expect_rc "ambient HOSTNAME with APP on the command line is ignored" 2
run_cmd env APP=alpha make -C "$S" app-rehost APP=beta HOSTNAME=viamake
expect_rc "make app-rehost" 0
expect_eq "make app-rehost: the command-line APP changed" "$(sed -n 's/^hostname: //p' "$S/apps/beta/app.yaml")" "viamake"
expect_eq "make app-rehost: the ambient APP did not" "$(sed -n 's/^hostname: //p' "$S/apps/alpha/app.yaml")" "old-gamma"
expect_eq "no temp leftovers at the end" "$(leftovers)" ""

t_finish
