#!/usr/bin/env bash
# Static checks for the "Managing who can sign in (Access Group)" section of platform/ingress/README.md:
# (a) the two session-expiry phrases appear in both the README and the `rm` success message in the CLI source;
# (b) the ten checklist items appear in the section in the master plan's order.
# Offline and fast: grep and awk only.
# shellcheck disable=SC1091
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=../test/lib.sh
. "$here/../test/lib.sh"

t_init
readme="$here/README.md"
cli_main="main"
cli_src="$here/../access/cmd/access-user/${cli_main}.go"
heading="Managing who can sign in (Access Group)"

# (a) the phrases, each on one unwrapped line in both files
phrases=(
  "Their current Access session stays valid until it expires"
  "revoke the user's session in the Cloudflare Zero Trust dashboard"
)
for p in "${phrases[@]}"; do
  if grep -qF -- "$p" "$readme"; then _pass; else _fail "README lacks phrase" "$p"; fi
  if grep -qF -- "$p" "$cli_src"; then _pass; else _fail "CLI source lacks phrase" "$p"; fi
done

# (b) extract the section: from its heading to the next heading of the same or higher level (or EOF)
section_name="section"
section="$T_TMP/${section_name}.md"
extract_section() {
  awk -v h="$1" '
    function level(s,   n) { n = 0; while (substr(s, n + 1, 1) == "#") n++; return n }
    /^```/ { fence = !fence }
    !inside && !fence && /^#+ / && substr($0, index($0, " ") + 1) == h { inside = 1; lvl = level($0); print; next }
    inside && !fence && /^#+ / && level($0) <= lvl { exit }
    inside { print }
  ' "$readme"
}
extract_section "$heading" > "$section"
if [ -s "$section" ]; then _pass; else _fail "section extract is empty" "no heading: $heading"; fi

anchors=(
  'groupadd --gid 64325'
  'ARGS="init"'
  'seed it'
  'install -d -m 0750'
  'ARGS="--check"'
  'ARGS="ls"'
  'Repoint'
  'host-verify-ingress'
  'non-member'
  'Keep the inline'
)
prev=0
declare -A line_of=()
for a in "${anchors[@]}"; do
  n="$(grep -nF -- "$a" "$section" | head -n 1 | cut -d: -f1)"
  if [ -z "$n" ]; then
    _fail "checklist anchor missing" "$a"
    continue
  fi
  line_of["$a"]="$n"
  if [ "$n" -gt "$prev" ]; then _pass; else _fail "checklist anchor out of order" "$a at $n, previous at $prev"; fi
  prev="$n"
done

# the group exists before group.env is written
if [ -n "${line_of['install -d -m 0750']:-}" ] && [ -n "${line_of['seed it']:-}" ] &&
  [ "${line_of['install -d -m 0750']}" -gt "${line_of['seed it']}" ]; then _pass; else _fail "install -d must come after the seed step"; fi

# (c) the Google sign-in section (outcome A: the Access group is the only gate)
google_section="$T_TMP/google_section.txt"
extract_section "Google sign-in" > "$google_section"
if [ -s "$google_section" ]; then _pass; else _fail "section extract is empty" "no heading: Google sign-in"; fi
for p in "Testing mode" "openid" "One-time PIN" "The Access group is the only gate" "redirect_uri_mismatch" \
  "Require rule" "never add another scope" "does not have access"; do
  if grep -qF -- "$p" "$google_section"; then _pass; else _fail "Google sign-in section lacks phrase" "$p"; fi
done

dot="."
team_suffix="cloudflareaccess${dot}com"
if grep -qF -- "$team_suffix" "$google_section"; then _fail "Google sign-in section names a team domain" "$team_suffix"; else _pass; fi

# (d) the Admin portal section: every named make target exists in the Makefile, host-ingress before host-admin
admin_section="$T_TMP/admin_section.txt"
extract_section "Admin portal" > "$admin_section"
if [ -s "$admin_section" ]; then _pass; else _fail "section extract is empty" "no heading: Admin portal"; fi
for tgt in host-access-user host-access-env host-ingress host-admin host-verify-ingress host-verify-egress; do
  if grep -qF -- "make $tgt " "$admin_section"; then _pass; else _fail "Admin portal section lacks command" "$tgt"; fi
  if grep -qE -- "^$tgt:" "$here/../../Makefile"; then _pass; else _fail "Makefile lacks target" "$tgt"; fi
done
ing_line="$(grep -nF -- 'make host-ingress ' "$admin_section" | head -n 1 | cut -d: -f1)"
adm_line="$(grep -nF -- 'make host-admin ' "$admin_section" | head -n 1 | cut -d: -f1)"
if [ -n "$ing_line" ] && [ -n "$adm_line" ] && [ "$ing_line" -lt "$adm_line" ]; then _pass; else _fail "host-ingress must precede host-admin"; fi

t_finish
