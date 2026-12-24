#!/usr/bin/env bash
# check-notifs-ids.sh: the notifs_id contract `make lint` enforces. Each problem prints `<path>: <reason>` on stdout and
# the script exits 1 (2 on usage).
#
#   platform/lint/check-notifs-ids.sh [--root DIR] [--base REF]
#
# For every tracked apps/<name>/app.yaml:
#   1. a `notifs_id` is present and valid (^[a-z0-9][a-z0-9_]{0,57}$; new ids are 10 characters ^[a-z][a-z0-9]{9}$);
#   2. no two apps share one, and none is an underscore-extension of another;
#   3. immutability: an app that already had a `notifs_id` at the merge base (default: merge-base of HEAD and
#      origin/main) keeps exactly that id. The app is matched by lineage, so a rename (the base name is now in
#      previous_names) is still the same app. Removing or changing one is refused. An app deleted outright has nothing
#      to compare. The one exception is a change listed in platform/lint/notifs-id-changes.txt as
#      `<app-name> <old-id> <new-id>` (current name, base id, head id: all three must match exactly), for a hub app_id
#      the operator has already renamed in place. A removal is never exempt, and a malformed line there is a problem;
#   4. the backfill: an id added where the base had none must be the legacy stem (name, `-` as `_`) for a base
#      `notifs: true` app, else a new-format id; an app new since the base must carry a new-format id.
# When the base ref does not exist the immutability check fails closed, except on a `push` event
# (GITHUB_EVENT_NAME=push, e.g. the first run on a new branch), where it is skipped with a notice.
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
# SC1091: sourced by relative path.
# shellcheck source=../lib/notifs-app-id.sh disable=SC1091
. "$here/../lib/notifs-app-id.sh"

root=""
base_ref="origin/main"
while [ $# -gt 0 ]; do
  case "$1" in
    --root) [ $# -ge 2 ] || { echo "missing value for --root" >&2; exit 2; }; root="$2"; shift 2 ;;
    --base) [ $# -ge 2 ] || { echo "missing value for --base" >&2; exit 2; }; base_ref="$2"; shift 2 ;;
    -h | --help) sed -n '2,19p' "$0"; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
[ -n "$root" ] || root="$(git rev-parse --show-toplevel)" || exit 2

NEW_ID_RE='^[a-z][a-z0-9]{9}$'
problems=0
problem() {
  echo "$1: $2"
  problems=$((problems + 1))
}

tmp="$(mktemp -d)" || exit 2
trap 'rm -rf "$tmp"' EXIT

# read_yaml <file>: sets the globals y_name, y_id, y_notifs, y_prev (newline-separated) from an app.yaml file.
read_yaml() {
  local flat="$tmp/flat"
  y_name="" y_id="" y_notifs="" y_prev=""
  ys_flatten < "$1" > "$flat" 2> /dev/null || return 1
  y_name="$(ys_get "$flat" name)"
  y_notifs="$(ys_get "$flat" notifs)"
  y_id="$(ys_get "$flat" notifs_id)"
  y_prev="$(ys_list "$flat" previous_names)"
  return 0
}

# The reviewed one-off changes: allowed_change["<app-name> <old-id>"]=<new-id>. A missing file allows nothing. Each
# non-comment line must be exactly three fields (a valid app name, two different valid ids); anything else, and a
# second line for the same app and old id, is a problem rather than being skipped.
APP_NAME_RE='^[a-z][a-z0-9-]{1,30}$'
changes_rel="platform/lint/notifs-id-changes.txt"
declare -A allowed_change=()
if [ -e "$root/$changes_rel" ]; then
  lineno=0
  while IFS= read -r line || [ -n "$line" ]; do
    lineno=$((lineno + 1))
    case "$line" in '' | '#'*) continue ;; esac
    read -r -a f <<< "$line"
    if [ "${#f[@]}" -ne 3 ] || ! [[ "${f[0]}" =~ $APP_NAME_RE ]] || ! [[ "${f[1]}" =~ $NOTIFS_STEM_RE ]] \
      || ! [[ "${f[2]}" =~ $NOTIFS_STEM_RE ]] || [ "${f[1]}" = "${f[2]}" ]; then
      problem "$changes_rel:$lineno" "malformed entry '$line' (want '<app-name> <old-id> <new-id>' with two different valid ids)"
      continue
    fi
    if [ -n "${allowed_change["${f[0]} ${f[1]}"]+x}" ]; then
      problem "$changes_rel:$lineno" "duplicate entry for app '${f[0]}' and old id '${f[1]}'"
      continue
    fi
    allowed_change["${f[0]} ${f[1]}"]="${f[2]}"
  done < "$root/$changes_rel"
fi

declare -A head_id_by_name=() head_name_by_prev=() seen_id=() head_rel_by_name=() matched=()
head_files="$(git -C "$root" ls-files -z -- 'apps/*/app.yaml' | tr '\0' '\n' | grep -E '^apps/[^/]+/app\.yaml$' || true)"

while IFS= read -r rel; do
  [ -n "$rel" ] || continue
  if ! read_yaml "$root/$rel"; then
    problem "$rel" "cannot read app.yaml"
    continue
  fi
  if [ -z "$y_id" ]; then
    problem "$rel" "no notifs_id (every app carries a permanent one; make app-new generates it)"
  elif ! [[ "$y_id" =~ $NOTIFS_STEM_RE ]]; then
    problem "$rel" "notifs_id '$y_id' is not valid (^[a-z0-9][a-z0-9_]{0,57}\$)"
  elif [ -n "${seen_id[$y_id]-}" ]; then
    problem "$rel" "notifs_id '$y_id' is already used by ${seen_id[$y_id]}"
  else
    seen_id[$y_id]="$rel"
  fi
  if [ -z "$y_name" ]; then
    problem "$rel" "no name"
    continue
  fi
  if [ -n "${head_rel_by_name[$y_name]+x}" ]; then
    problem "$rel" "name '$y_name' is already declared by ${head_rel_by_name[$y_name]}"
    continue
  fi
  head_id_by_name[$y_name]="$y_id"
  head_rel_by_name[$y_name]="$rel"
  while IFS= read -r p; do
    [ -n "$p" ] && head_name_by_prev[$p]="$y_name"
  done <<< "$y_prev"
done <<< "$head_files"

# No id may be an underscore-extension of another (`chores` and `chores_2`): the hub reads `apps_<id>` and a longer id
# that starts with a shorter one plus `_` could be mistaken for it. New ids have no underscore, so only legacy stems can.
for a in "${!seen_id[@]}"; do
  for b in "${!seen_id[@]}"; do
    [ "$a" != "$b" ] || continue
    if [[ "$b" == "${a}_"* ]]; then
      problem "${seen_id[$b]}" "notifs_id '$b' is an underscore-extension of '$a' (${seen_id[$a]})"
    fi
  done
done

# Immutability against the merge base.
base=""
if git -C "$root" rev-parse --verify --quiet "$base_ref^{commit}" > /dev/null; then
  base="$(git -C "$root" merge-base HEAD "$base_ref" 2> /dev/null)" || base=""
fi
if [ -z "$base" ]; then
  if [ "${GITHUB_EVENT_NAME-}" = "push" ]; then
    echo "check-notifs-ids: notice: no merge base with '$base_ref' on a push event; immutability check skipped" >&2
  else
    problem "$base_ref" "no merge base to compare notifs_id against (fetch it, or pass --base); failing closed"
  fi
else
  base_files="$(git -C "$root" ls-tree -r --name-only "$base" -- apps/ | grep -E '^apps/[^/]+/app\.yaml$' || true)"
  while IFS= read -r rel; do
    [ -n "$rel" ] || continue
    if ! git -C "$root" show "$base:$rel" > "$tmp/base.yaml" 2> /dev/null || ! read_yaml "$tmp/base.yaml"; then
      problem "$rel" "cannot read the app.yaml at the merge base; failing closed"
      continue
    fi
    [ -n "$y_name" ] || continue # a nameless base file has no lineage to match
    b_name="$y_name" b_id="$y_id" b_notifs="$y_notifs"
    if [ -n "${head_id_by_name[$b_name]+x}" ]; then
      cur_name="$b_name"
    elif [ -n "${head_name_by_prev[$b_name]-}" ]; then
      cur_name="${head_name_by_prev[$b_name]}"
    else
      continue # the app was removed
    fi
    matched[$cur_name]=1
    cur_id="${head_id_by_name[$cur_name]}"
    if [ -n "$b_id" ]; then
      if [ "$cur_id" != "$b_id" ]; then
        if [ -n "$cur_id" ] && [ "${allowed_change["$cur_name $b_id"]-}" = "$cur_id" ]; then
          echo "check-notifs-ids: notice: notifs_id of '$cur_name' changed from '$b_id' to '$cur_id', allowed by $changes_rel" >&2
        else
          problem "$rel" "notifs_id of '$cur_name' changed from '$b_id' to '${cur_id:-<none>}' (permanent: never edit or remove it)"
        fi
      fi
    elif [ -n "$cur_id" ]; then
      # The backfill: the base had no id. A notifs app keeps today's derived stem (its name, `-` as `_`) so its hub id
      # does not change; any other app gets a fresh new-format id.
      if [ "$b_notifs" = "true" ]; then
        [ "$cur_id" = "${b_name//-/_}" ] \
          || problem "${head_rel_by_name[$cur_name]}" "notifs_id of notifs app '$cur_name' must be its legacy stem '${b_name//-/_}' (got '$cur_id')"
      elif ! [[ "$cur_id" =~ $NEW_ID_RE ]]; then
        problem "${head_rel_by_name[$cur_name]}" "notifs_id '$cur_id' of '$cur_name' must match $NEW_ID_RE"
      fi
    fi
  done <<< "$base_files"
  # An app new since the base always gets a new-format id (make app-new writes it).
  for n in "${!head_id_by_name[@]}"; do
    [ -z "${matched[$n]+x}" ] || continue
    cur_id="${head_id_by_name[$n]}"
    [ -z "$cur_id" ] || [[ "$cur_id" =~ $NEW_ID_RE ]] \
      || problem "${head_rel_by_name[$n]}" "notifs_id '$cur_id' of new app '$n' must match $NEW_ID_RE"
  done
fi

[ "$problems" -eq 0 ] || exit 1
exit 0
