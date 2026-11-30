#!/usr/bin/env bash
# notifs-app-id.sh: the 4irl-notifs app_id of a platform app, sourced (not run).
#
#   . platform/lib/notifs-app-id.sh
#   notifs_app_id_from_stem <stem>     prints `apps_<stem>`; returns 1 (prints nothing) for a refused stem
#   notifs_stem <app.yaml>             prints the file's top-level `notifs_id`; returns 1 (prints nothing) when it is
#                                      missing, empty, unreadable or refused
#   notifs_app_id <app.yaml>           the two together: `apps_<notifs_id>` of that app.yaml, or 1 (nothing printed)
#
# The id is read from the `notifs_id` key, never derived from the app's name (a rename must not touch the hub), and a
# missing key is a refusal, never a fallback to the name (fail closed). The Go twin lives in the app template
# (templates/go-react/internal/platform). Both are tested against one shared fixture,
# templates/go-react/internal/platform/testdata/notifs-app-ids.txt (stem TAB app_id, or REFUSED), so the two
# implementations cannot drift. The result always matches ^[a-z0-9][a-z0-9_]{0,62}$.

_notifs_lib_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# SC1091: sourced by relative path.
# shellcheck source=yaml-subset.sh disable=SC1091
. "$_notifs_lib_dir/yaml-subset.sh"

NOTIFS_APP_ID_PREFIX='apps_'
NOTIFS_STEM_RE='^[a-z0-9][a-z0-9_]{0,57}$'
NOTIFS_APP_ID_RE='^[a-z0-9][a-z0-9_]{0,62}$'

notifs_app_id_from_stem() {
  local stem="${1-}" id
  [[ "$stem" =~ $NOTIFS_STEM_RE ]] || return 1
  id="${NOTIFS_APP_ID_PREFIX}${stem}"
  [[ "$id" =~ $NOTIFS_APP_ID_RE ]] || return 1
  printf '%s\n' "$id"
}

notifs_stem() {
  local file="${1-}" flat stem rc=0
  [ -n "$file" ] && [ -f "$file" ] && [ -r "$file" ] || return 1
  flat="$(mktemp)" || return 1
  ys_flatten < "$file" > "$flat" 2> /dev/null || rc=$?
  if [ "$rc" -eq 0 ]; then stem="$(ys_get "$flat" notifs_id)"; fi
  rm -f "$flat"
  [ "$rc" -eq 0 ] && [[ "${stem-}" =~ $NOTIFS_STEM_RE ]] || return 1
  printf '%s\n' "$stem"
}

notifs_app_id() {
  local stem
  stem="$(notifs_stem "${1-}")" || return 1
  notifs_app_id_from_stem "$stem"
}
