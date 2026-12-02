#!/usr/bin/env bash
# check-notifs-manifest.sh <manifest.json> -- structural check of the platform notifs manifest (platform/notifs/manifest.json).
# The manifest is applied by the 4irl-notifs hub action; this repo is public, so it may hold only {"env": "NAME"} references where
# a secret belongs, never a value. The one destination is the hub's runtime form: declared by name, type and kind with no secret, so
# the hub creates it waiting for a URL and the operator fills the URL in the hub admin UI. Checks: valid JSON; app_id apps_platform;
# one discord destination apps_platform_discord of kind health, registered runtime, with no keys beyond those four (so no secrets,
# config or enabled); routes status, jobs and backup, each to that destination; heartbeat backup (period 24h, grace at least 1h,
# destination apps_platform_discord); no URL ("://") anywhere in the file. Prints one `FAIL <reason>` line per problem (never the
# offending value) and exits 1; prints `notifs-manifest: OK` and exits 0 otherwise.
# SC2016: the jq filters are single-quoted on purpose ($refs is a jq variable, not a shell one).
# shellcheck disable=SC2016
set -euo pipefail

[ $# -eq 1 ] || { echo "usage: check-notifs-manifest.sh <manifest.json>" >&2; exit 2; }
file="$1"
[ -f "$file" ] || { echo "FAIL file missing" >&2; exit 1; }
jq -e . "$file" > /dev/null 2>&1 || { echo "FAIL not valid JSON"; exit 1; }

failures=0
fail() { echo "FAIL $1"; failures=$((failures + 1)); }
# check <reason> <jq boolean filter>: fail unless the filter is true for the manifest
check() { [ "$(jq -r "$2" "$file" 2> /dev/null || echo false)" = "true" ] || fail "$1"; }

check "app_id must be apps_platform" '.app_id == "apps_platform"'
check "exactly one destination apps_platform_discord of type discord" \
  '(.destinations | length) == 1 and .destinations[0].name == "apps_platform_discord" and .destinations[0].type == "discord"'
# The runtime form holds no secret at all: the URL lives only in the hub, filled by the operator.
check "destination must be the runtime form: kind health, registered runtime, no secrets, config or enabled" \
  '.destinations[0] | (keys | sort) == ["kind","name","registered","type"] and .kind == "health" and .registered == "runtime"'
check "routes must be exactly status, jobs and backup, each to apps_platform_discord only" \
  '([.routes[]?.channel] | sort) == ["backup","jobs","status"] and all(.routes[]?; .destinations == ["apps_platform_discord"])'
check "heartbeat backup must have period 24h, grace of at least 1h and destination apps_platform_discord" \
  '(.heartbeats | length) == 1 and .heartbeats[0].name == "backup" and .heartbeats[0].period == "24h"
   and .heartbeats[0].destinations == ["apps_platform_discord"]
   and (.heartbeats[0].grace | type == "string" and test("^[0-9]+[smhd]$"))
   and ((.heartbeats[0].grace | .[:-1] | tonumber) * ({"s":1,"m":60,"h":3600,"d":86400}[.heartbeats[0].grace[-1:]]) >= 3600)'
check "no string anywhere may contain a URL" '[.. | strings | select(contains("://"))] | length == 0'

if [ "$failures" -gt 0 ]; then
  echo "notifs-manifest: $failures finding(s)" >&2
  exit 1
fi
echo "notifs-manifest: OK"
