#!/usr/bin/env bash
# app-rehost.sh: change only the public hostname of a registered app. Offline: no network, ssh, git or host call.
#
#   platform/scaffold/app-rehost.sh APP --hostname LABEL
#   make app-rehost APP=<name> HOSTNAME=<label>
#
# Sets or replaces only the top-level `hostname:` line of apps/<APP>/app.yaml; every other byte is preserved. The edit
# is made on a temp copy beside app.yaml, validated there (validate-app-yaml.sh for the shape and the reserved names,
# check-unique-hosts.sh against every other app), and only then renamed over app.yaml, so any refusal leaves the tree
# byte-identical. The database, secrets, backups and notifications identity are untouched.
#
# Exit 0: the hostname was changed. Exit 1: refused or failed; apps/ is exactly as before. Exit 2: usage.
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$here/../.." && pwd)"
apps="$repo/apps"

die() { echo "app-rehost: $*" >&2; exit 1; }
usage() {
  echo "usage: app-rehost.sh APP --hostname LABEL" >&2
  exit 2
}

name=""
label=""
have_label=0
while [ $# -gt 0 ]; do
  case "$1" in
    --hostname) [ $# -ge 2 ] || usage; label="$2"; have_label=1; shift 2 ;;
    -h | --help) sed -n '2,12p' "$0"; exit 0 ;;
    -*) echo "app-rehost: unknown argument: $1" >&2; usage ;;
    *) [ -z "$name" ] || usage; name="$1"; shift ;;
  esac
done
[ -n "$name" ] || { echo "app-rehost: APP is required" >&2; usage; }
[ "$have_label" -eq 1 ] && [ -n "$label" ] || { echo "app-rehost: --hostname (HOSTNAME=) is required" >&2; usage; }

tmpyaml=""
cleanup() {
  local rc=$?
  [ -z "$tmpyaml" ] || rm -f -- "$tmpyaml"
  return "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

# The label becomes part of a sed expression, so the shape is checked here (the validator checks it again).
[[ "$name" =~ ^[a-z][a-z0-9-]{1,30}$ ]] || die "refused: app name '$name' must match ^[a-z][a-z0-9-]{1,30}\$"
[[ "$label" =~ ^[a-z][a-z0-9-]{1,30}$ ]] || die "refused: hostname '$label' must match ^[a-z][a-z0-9-]{1,30}\$ (one DNS label: lowercase letters, digits, hyphens)"

yaml="$apps/$name/app.yaml"
[ -f "$yaml" ] && [ ! -L "$yaml" ] || die "refused: unknown app '$name' (no apps/$name/app.yaml)"

[ -r "$yaml" ] || die "refused: apps/$name/app.yaml is not readable"
count="$(grep -c '^hostname:' "$yaml")"
[ "$count" -le 1 ] || die "refused: apps/$name/app.yaml has $count hostname: lines"
# The current value: CR, a trailing ' # comment' and quotes dropped. (A comment on the replaced hostname: line is dropped
# with the line; every other line is untouched.)
clean_value() { sed -e 's/\r$//' -e 's/[ \t]#.*$//' -e 's/[ \t]*$//' -e "s/^[\"']//" -e "s/[\"']\$//"; }
current="$(sed -n 's/^hostname:[ \t]*//p' "$yaml" | clean_value)"
[ -n "$current" ] || current="$(sed -n 's/^name:[ \t]*//p' "$yaml" | head -n 1 | clean_value)"
[ "$label" != "$current" ] || die "refused: '$label' is already the public hostname of '$name'"

# The edit, on a temp copy in the same directory (so the final rename is atomic).
tmpyaml="$(mktemp "$apps/$name/.app.yaml.rehost.XXXXXX")" || die "cannot create a temp file under apps/$name/"
if [ "$count" -eq 1 ]; then
  sed "s/^hostname:.*/hostname: $label/" "$yaml" > "$tmpyaml" || die "writing the temp copy failed"
else
  cp -- "$yaml" "$tmpyaml" || die "writing the temp copy failed"
  if [ -s "$tmpyaml" ] && [ -n "$(tail -c 1 "$tmpyaml")" ]; then
    printf '\n' >> "$tmpyaml" || die "writing the temp copy failed"
  fi
  printf 'hostname: %s\n' "$label" >> "$tmpyaml" || die "writing the temp copy failed"
fi
chmod "$(stat -c %a -- "$yaml")" -- "$tmpyaml" || die "chmod of the temp copy failed"

# Validate the result: the shape and reserved names, then the cross-app claims (every other app plus the temp copy).
report() { # <label> <output>
  local line
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    line="${line//"$tmpyaml"/apps/$name/app.yaml}"
    printf 'app-rehost: refused (%s): %s\n' "$1" "$line" >&2
  done <<< "$2"
}
if ! out="$("$here/../registry/validate-app-yaml.sh" "$tmpyaml" 2>&1)"; then
  report "app.yaml" "$out"
  die "nothing was changed (apps/ is unchanged)"
fi
others=()
for other in "$apps"/*/app.yaml; do
  [ -f "$other" ] || continue
  [ "$other" != "$yaml" ] || continue
  others+=("$other")
done
if ! out="$("$here/../registry/check-unique-hosts.sh" ${others[@]+"${others[@]}"} "$tmpyaml" 2>&1)"; then
  report "unique hosts" "$out"
  die "nothing was changed (apps/ is unchanged)"
fi

mv -f -- "$tmpyaml" "$yaml" || die "renaming the new app.yaml into place failed"
tmpyaml=""

cat << EOF
app-rehost: apps/$name/app.yaml now serves '$name' at hostname '$label' (was '$current').
Post-merge notes (nothing else changed: database, secrets, backups and notifications are untouched):
  1. The next deploy rewrites the route: the new address starts answering and the old address ($current) stops answering.
  2. Recreate any Cloudflare Access exception or explicit DNS record for the new host '$label' (outside this repo).
  3. Bookmarks and saved setup links on the old host break; notifications links derive from APP_HOSTNAME, so the hub is unaffected.
EOF
