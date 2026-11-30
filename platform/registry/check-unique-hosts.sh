#!/usr/bin/env bash
# check-unique-hosts.sh: cross-app claim checker for the per-app registry files apps/<name>/app.yaml.
#
#   platform/registry/check-unique-hosts.sh <app.yaml>...
#
# Each file claims the set {name, hostname (when set)}; a value claimed by two different apps is refused. That
# covers two apps sharing a hostname and a hostname equal to another app's name. It also refuses a name or hostname
# equal to a `previous_names` entry of a different app (an app may reuse its own previous names), except the one
# case of a rename in flight: an app's own name equal to a previous name of an app with the same `notifs_id`. One "file: reason" line per
# problem on stdout. Exit 0: no value is claimed twice. Exit 1: a clash, or a file that cannot be read or has no
# name (never skipped). Exit 2: usage (no file, or the same path given twice). Shape and reserved rules are the
# validator's job (validate-app-yaml.sh), not re-checked here.
#
# Used by `make lint` (via validate-tracked.sh) and installed beside the validator for deploy.sh's preflight, so
# lint and host agree by construction. Sources ../lib/yaml-subset.sh relative to itself, as the validator does.
# shellcheck disable=SC1091
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=../lib/yaml-subset.sh
. "$here/../lib/yaml-subset.sh"

if [ "$#" -lt 1 ]; then
  echo "usage: $0 <app.yaml>..." >&2
  exit 2
fi

declare -A seen_path=()
for f in "$@"; do
  if [ -n "${seen_path[$f]:-}" ]; then
    echo "$0: the same path given twice: $f" >&2
    exit 2
  fi
  seen_path["$f"]=1
done

problems=0
flat=""
trap 'rm -f "$flat"' EXIT
declare -A owner_file=()
declare -A owner_app=()
declare -A notifs_of=()
all_claims=()
all_previous=()

for f in "$@"; do
  rm -f "$flat"
  flat="$(mktemp)"
  if ! ys_flatten < "$f" > "$flat" 2> /dev/null; then
    printf '%s: cannot read name\n' "$f"
    problems=$((problems + 1))
    continue
  fi
  name="$(ys_get "$flat" name)"
  if [ -z "$name" ]; then
    printf '%s: cannot read name\n' "$f"
    problems=$((problems + 1))
    continue
  fi
  hostname="$(ys_get "$flat" hostname)"
  notifs_of["$name"]="$(ys_get "$flat" notifs_id)"
  claims=("$name")
  if [ -n "$hostname" ] && [ "$hostname" != "$name" ]; then
    claims+=("$hostname")
  fi
  for v in "${claims[@]}"; do
    if [ -n "${owner_file[$v]:-}" ]; then
      printf "%s: '%s' is also claimed by app '%s' (%s)\n" "$f" "$v" "${owner_app[$v]}" "${owner_file[$v]}"
      problems=$((problems + 1))
    else
      owner_file["$v"]="$f"
      owner_app["$v"]="$name"
    fi
    all_claims+=("$f"$'\t'"$name"$'\t'"$v")
  done
  # The app's previous names are held back for the other apps (its own are free to use again).
  while IFS= read -r v; do
    [ -n "$v" ] || continue
    all_previous+=("$f"$'\t'"$name"$'\t'"$v")
  done < <(ys_list "$flat" previous_names)
done

# A name or hostname one app claims must not be a previous name of a different app (the old address and name stay
# reserved for the app that held them; that app itself may take them back).
for claim in ${all_claims[@]+"${all_claims[@]}"}; do
  IFS=$'\t' read -r cfile capp cvalue <<< "$claim"
  for prev in ${all_previous[@]+"${all_previous[@]}"}; do
    IFS=$'\t' read -r pfile papp pvalue <<< "$prev"
    if [ "$cvalue" = "$pvalue" ] && [ "$capp" != "$papp" ]; then
      # A rename in flight is not a clash: the old app's own name is the new app's previous name while both are registered
      # (the old entry stays on the host until it is removed), and the two share the permanent notifs_id.
      if [ "$cvalue" = "$capp" ] && [ -n "${notifs_of[$capp]:-}" ] && [ "${notifs_of[$capp]}" = "${notifs_of[$papp]:-}" ]; then
        continue
      fi
      printf "%s: '%s' is a previous name of app '%s' (%s)\n" "$cfile" "$cvalue" "$papp" "$pfile"
      problems=$((problems + 1))
    fi
  done
done

[ "$problems" -eq 0 ] || exit 1
exit 0
