#!/usr/bin/env bash
# app-which.sh: find the app behind an id, a name or an address (offline, reads apps/*/app.yaml).
#
#   platform/registry/app-which.sh [--root DIR] <text>
#
# <text> may be: an app name, a previous name, a display name (case-insensitive), a `notifs_id` stem, a full `app_id`
# (`apps_<stem>`), an ntfy topic (`<app_id>-<person_hash>-<channel>` or `<app_id>-broadcast`), a hub destination name
# (`<app_id>_<suffix>`), a heartbeat path (`/v1/heartbeats/<app_id>/<name>`), a hostname label or a full host
# (`<label>.<domain>`), a container name (`app-<name>`), or a database or role name (the name with `-` as `_`).
#
# Every comparison is an exact token match, never a substring: `foo` never matches `foo-bar`. A direct match (name, previous
# name, display name, stem, app_id, host, container, database) wins over a derived one (topic, destination, heartbeat); a
# derived match is only used when nothing matches directly.
#
# Prints one block per match: name, display name, app_id, hostname, previous names, app.yaml path.
# Fail closed: an invalid app.yaml prints an error and exits 1 with no result.
# Exit codes: 0 one match | 1 no match (`no app matches <text>`) or invalid registry | 2 ambiguous (every match listed) or usage.
# --root DIR is the repo root holding apps/ (default: this script's repo); it exists for the tests.
# shellcheck disable=SC1091
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=../lib/yaml-subset.sh
. "$here/../lib/yaml-subset.sh"
# shellcheck source=../lib/notifs-app-id.sh
. "$here/../lib/notifs-app-id.sh"

root="$(cd "$here/../.." && pwd)"
query=""
have_query=0

usage() {
  echo "usage: $0 [--root DIR] <text>" >&2
  exit 2
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --root)
      [ "$#" -ge 2 ] || usage
      root="$2"
      shift 2
      ;;
    --)
      shift
      break
      ;;
    -*) usage ;;
    *)
      [ "$have_query" -eq 0 ] || usage
      query="$1"
      have_query=1
      shift
      ;;
  esac
done
if [ "$#" -gt 0 ]; then
  [ "$have_query" -eq 0 ] && [ "$#" -eq 1 ] || usage
  query="$1"
  have_query=1
fi
[ "$have_query" -eq 1 ] && [ -n "$query" ] || usage

die() {
  echo "app-which: $1" >&2
  exit 1
}

work="$(mktemp -d)" || die "cannot create a temp dir"
trap 'rm -rf "$work"' EXIT

files=()
for f in "$root"/apps/*/app.yaml; do
  [ -e "$f" ] || [ -L "$f" ] || continue
  files+=("$f")
done
if [ "${#files[@]}" -gt 0 ]; then
  if ! "$here/validate-app-yaml.sh" "${files[@]}" > "$work/validate.txt" 2>&1; then
    cat "$work/validate.txt" >&2
    die "invalid app.yaml, no result"
  fi
fi

# Lower-case a value for the case-insensitive display-name compare (and the rest: every other key is lower-case already).
lower() { printf '%s' "$1" | tr '[:upper:]' '[:lower:]'; }

q="$(lower "$query")"
tab=$'\t'

# Derived-form pieces of the query, computed once.
hb_id=""
if [[ "$q" =~ ^/v1/heartbeats/([^/]+)/[^/]+$ ]]; then hb_id="${BASH_REMATCH[1]}"; fi
host_label=""
if [[ "$q" =~ ^([a-z][a-z0-9-]{1,30})(\.[a-z0-9-]+)+\.[a-z0-9-]+$ ]]; then host_label="${BASH_REMATCH[1]}"; fi

: > "$work/direct.txt"
: > "$work/derived.txt"

for f in "${files[@]}"; do
  ys_flatten < "$f" > "$work/flat.tsv" 2> "$work/flat.err" || die "cannot read $f: $(head -n 1 "$work/flat.err")"
  name="$(ys_get "$work/flat.tsv" name)"
  display="$(ys_get "$work/flat.tsv" display_name)"
  stem="$(ys_get "$work/flat.tsv" notifs_id)"
  host="$(ys_get "$work/flat.tsv" hostname)"
  [ -n "$host" ] || host="$name"
  app_id="-"
  if [ -n "$stem" ]; then app_id="$(notifs_app_id_from_stem "$stem")" || app_id="-"; fi
  prev=()
  while IFS= read -r p; do
    [ -n "$p" ] && prev+=("$p")
  done < <(ys_list "$work/flat.tsv" previous_names)
  rel="apps/$(basename "$(dirname "$f")")/app.yaml"
  prev_joined="-"
  if [ "${#prev[@]}" -gt 0 ]; then prev_joined="$(
    IFS=,
    printf '%s' "${prev[*]}" | sed 's/,/, /g'
  )"; fi

  direct=0
  derived=0
  [ "$q" = "$name" ] && direct=1
  [ "$q" = "$(lower "${display:-$name}")" ] && direct=1
  [ "$q" = "$host" ] && direct=1
  [ "$q" = "app-$name" ] && direct=1
  [ "$q" = "${name//-/_}" ] && direct=1
  [ -n "$host_label" ] && [ "$host_label" = "$host" ] && direct=1
  for p in ${prev[@]+"${prev[@]}"}; do
    [ "$q" = "$p" ] && direct=1
  done
  # `[ cond ] && direct=1` on a failing test is not an error here: the script runs without `set -e`.
  if [ -n "$stem" ]; then [ "$q" = "$stem" ] && direct=1; fi
  if [ "$app_id" != "-" ]; then
    [ "$q" = "$app_id" ] && direct=1
    # Topic: <app_id>-broadcast or <app_id>-<person_hash>-<channel>; destination: <app_id>_<suffix>; heartbeat path.
    case "$q" in
      "$app_id"-*)
        rest="${q#"$app_id"-}"
        if [ "$rest" = broadcast ] || [[ "$rest" =~ ^[a-z0-9]+-[a-z0-9_-]+$ ]]; then derived=1; fi
        ;;
      "$app_id"_?*) derived=1 ;;
    esac
    [ "$hb_id" = "$app_id" ] && derived=1
  fi
  if [ "$direct" -eq 1 ]; then target="$work/direct.txt"; elif [ "$derived" -eq 1 ]; then target="$work/derived.txt"; else continue; fi
  printf '%s\t%s\t%s\t%s\t%s\t%s\n' "$name" "${display:-$name}" "$app_id" "$host" "$prev_joined" "$rel" >> "$target"
done

matches="$work/direct.txt"
[ -s "$matches" ] || matches="$work/derived.txt"
count="$(grep -c . "$matches")"
if [ "$count" -eq 0 ]; then
  echo "no app matches $query" >&2
  exit 1
fi

LC_ALL=C sort -t "$tab" -k1,1 "$matches" > "$work/sorted.txt"
[ "$count" -eq 1 ] || echo "app-which: $query is ambiguous, it matches $count apps:" >&2
first=1
while IFS="$tab" read -r m_name m_display m_id m_host m_prev m_rel; do
  [ "$first" -eq 1 ] || echo
  first=0
  printf 'name: %s\ndisplay_name: %s\napp_id: %s\nhostname: %s\nprevious_names: %s\napp.yaml: %s\n' \
    "$m_name" "$m_display" "$m_id" "$m_host" "$m_prev" "$m_rel"
done < "$work/sorted.txt"
[ "$count" -eq 1 ] || exit 2
exit 0
