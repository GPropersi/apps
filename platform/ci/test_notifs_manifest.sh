#!/usr/bin/env bash
# Tests for check-notifs-manifest.sh: the real platform/notifs/manifest.json passes; each mutated copy (a *.invalid URL literal where an
# {env: NAME} reference belongs, wrong heartbeat period or grace, wrong route set, wrong destination) is rejected, naming the rule.
# SC1091: sourced by relative path. SC2154: rc and out are set by run_cmd from lib.sh.
# shellcheck disable=SC1091,SC2154
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=../test/lib.sh
. "$here/../test/lib.sh"
checker="$here/check-notifs-manifest.sh"
real="$here/../notifs/manifest.json"

t_init

run_cmd "$checker" "$real"
expect_rc "real manifest passes" 0
expect_out_has "real manifest reports OK" "notifs-manifest: OK"

# mutate <name> <jq filter>: write a mutated copy of the real manifest to $T_TMP/<name>.json and print its path
mutate() {
  jq "$2" "$real" > "$T_TMP/$1.json"
  printf '%s' "$T_TMP/$1.json"
}

# The falsifiable case: a *.invalid placeholder URL literal in the secret position must be rejected, and never echoed.
bad="$(mutate literal-url '.destinations[0].secrets.webhook_url = "https://hooks.example.invalid/placeholder"')"
run_cmd "$checker" "$bad"
expect_rc "URL literal in a secret position is rejected" 1
expect_out_has "URL literal: names the secret rule" "env: NAME} references only"
expect_out_has "URL literal: names the URL rule" "no string anywhere may contain a URL"
expect_out_lacks "URL literal: the value is never printed" "example.invalid"

bad="$(mutate literal-token '.destinations[0].secrets.webhook_url = "not-an-env-reference"')"
run_cmd "$checker" "$bad"
expect_rc "non-URL literal in a secret position is rejected" 1

bad="$(mutate lower-env '.destinations[0].secrets.webhook_url = {"env": "lower_case"}')"
run_cmd "$checker" "$bad"
expect_rc "malformed env var name is rejected" 1

bad="$(mutate extra-key '.destinations[0].secrets.webhook_url = {"env": "X_Y", "value": "v"}')"
run_cmd "$checker" "$bad"
expect_rc "env reference with an extra key is rejected" 1

bad="$(mutate no-secret 'del(.destinations[0].secrets)')"
run_cmd "$checker" "$bad"
expect_rc "destination with no secret reference is rejected" 1

bad="$(mutate period '.heartbeats[0].period = "12h"')"
run_cmd "$checker" "$bad"
expect_rc "heartbeat period other than 24h is rejected" 1
expect_out_has "heartbeat period: names the heartbeat rule" "heartbeat backup must have"

bad="$(mutate grace-short '.heartbeats[0].grace = "30m"')"
run_cmd "$checker" "$bad"
expect_rc "grace under 1h is rejected" 1

bad="$(mutate grace-1h '.heartbeats[0].grace = "60m"')"
run_cmd "$checker" "$bad"
expect_rc "grace of exactly 1h (60m) is accepted" 0

bad="$(mutate hb-dest '.heartbeats[0].destinations = []')"
run_cmd "$checker" "$bad"
expect_rc "heartbeat without the destination is rejected" 1

bad="$(mutate app-id '.app_id = "apps_other"')"
run_cmd "$checker" "$bad"
expect_rc "wrong app_id is rejected" 1

bad="$(mutate dest-name '.destinations[0].name = "apps_platform_other"')"
run_cmd "$checker" "$bad"
expect_rc "wrong destination name is rejected" 1

bad="$(mutate route-missing 'del(.routes[2])')"
run_cmd "$checker" "$bad"
expect_rc "missing route is rejected" 1

bad="$(mutate route-extra '.routes += [{"channel": "extra", "destinations": ["apps_platform_discord"]}]')"
run_cmd "$checker" "$bad"
expect_rc "extra route is rejected" 1

bad="$(mutate route-dest '.routes[0].destinations = ["apps_platform_discord", "apps_platform_other"]')"
run_cmd "$checker" "$bad"
expect_rc "route to a second destination is rejected" 1

printf '{ not json' > "$T_TMP/broken.json"
run_cmd "$checker" "$T_TMP/broken.json"
expect_rc "invalid JSON is rejected" 1

run_cmd "$checker" "$T_TMP/missing.json"
expect_rc "missing file is rejected" 1

t_finish
