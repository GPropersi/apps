#!/usr/bin/env bash
# notifs-exchange-name.sh: the registrar-mode `name` (and display name) the notifs-app action takes for one platform app.
#
#   platform/ci/notifs-exchange-name.sh <app>                  prints the app's `notifs_id` stem (birthdays, abc1234567)
#   platform/ci/notifs-exchange-name.sh --display-name <app>   prints the app's `display_name`, else its name
#
# Run from the repo root: both read apps/<app>/app.yaml. The server derives the app id as the registrar prefix plus the
# stem, so the stem is the shared helper's app_id (platform/lib/notifs-app-id.sh) minus its `apps_` prefix. The id comes
# from the `notifs_id` key only, never from the name. Exit 1 (nothing printed) for a refused app name or an app.yaml
# with no usable notifs_id, 2 on usage.
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
# SC1091: sourced by relative path.
# shellcheck source=../lib/notifs-app-id.sh disable=SC1091
. "$here/../lib/notifs-app-id.sh"
# shellcheck source=../lib/yaml-subset.sh disable=SC1091
. "$here/../lib/yaml-subset.sh"

mode=stem
if [ "${1-}" = "--display-name" ]; then
  mode=display
  shift
fi
if [ "$#" -ne 1 ]; then
  echo "usage: notifs-exchange-name.sh [--display-name] <app>" >&2
  exit 2
fi
app="$1"
[[ "$app" =~ ^[a-z][a-z0-9-]{1,30}$ ]] || { echo "notifs-exchange-name: refused app name" >&2; exit 1; }
yaml="apps/$app/app.yaml"

# The platform's own identity (apps_platform) has no app.yaml: the literal name `platform` is its stem and `Platform` its
# display name. An app directory can never take that name (it would mint the platform's id), so refuse one.
if [ "$app" = platform ]; then
  [ ! -e "$yaml" ] || { echo "notifs-exchange-name: apps/platform exists; the name platform is reserved for the platform identity" >&2; exit 1; }
  if [ "$mode" = stem ]; then printf 'platform\n'; else printf 'Platform\n'; fi
  exit 0
fi

if [ "$mode" = stem ]; then
  stem="$(notifs_stem "$yaml")" || { echo "notifs-exchange-name: $yaml has no usable notifs_id" >&2; exit 1; }
  printf '%s\n' "$stem"
  exit 0
fi

[ -f "$yaml" ] && [ -r "$yaml" ] || { echo "notifs-exchange-name: $yaml is not readable" >&2; exit 1; }
flat="$(mktemp)" || exit 1
trap 'rm -f "$flat"' EXIT
ys_flatten < "$yaml" > "$flat" 2> /dev/null || { echo "notifs-exchange-name: $yaml is not valid app.yaml syntax" >&2; exit 1; }
display="$(ys_get "$flat" display_name)"
[ -n "$display" ] || display="$(ys_get "$flat" name)"
[ -n "$display" ] || { echo "notifs-exchange-name: $yaml has no name" >&2; exit 1; }
# Re-checked here (defence in depth: the value goes into $GITHUB_OUTPUT), byte-wise, same rule as the validator.
LC_ALL=C
[[ "$display" =~ ^[A-Za-z0-9][A-Za-z0-9\ .,\'\!\&+-]{0,59}$ ]] || { echo "notifs-exchange-name: display name in $yaml is not valid" >&2; exit 1; }
printf '%s\n' "$display"
