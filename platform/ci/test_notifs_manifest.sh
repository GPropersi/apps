#!/usr/bin/env bash
# Tests for check-notifs-manifest.sh: the real platform/notifs/manifest.json passes; each mutated copy (a secret, config or URL literal on the
# runtime-form destination, wrong heartbeat period or grace, wrong route set, wrong destination) is rejected, naming the rule.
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

# The runtime form carries no secret: a secrets, config or URL literal on the destination must be rejected, and never echoed.
bad="$(mutate literal-url '.destinations[0].secrets = {"webhook_url": "https://hooks.example.invalid/placeholder"}')"
run_cmd "$checker" "$bad"
expect_rc "a URL literal in a secrets map is rejected" 1
expect_out_has "URL literal: names the runtime-form rule" "destination must be the runtime form"
expect_out_has "URL literal: names the URL rule" "no string anywhere may contain a URL"
expect_out_lacks "URL literal: the value is never printed" "example.invalid"

bad="$(mutate env-secret '.destinations[0].secrets = {"webhook_url": {"env": "PLATFORM_DISCORD_WEBHOOK"}}')"
run_cmd "$checker" "$bad"
expect_rc "an env secret reference is rejected (the hub holds the URL)" 1
expect_out_has "env secret: names the runtime-form rule" "destination must be the runtime form"

bad="$(mutate extra-config '.destinations[0].config = {}')"
run_cmd "$checker" "$bad"
expect_rc "a config key is rejected" 1
expect_out_has "config: names the runtime-form rule" "destination must be the runtime form"

bad="$(mutate extra-enabled '.destinations[0].enabled = true')"
run_cmd "$checker" "$bad"
expect_rc "an enabled key is rejected" 1
expect_out_has "enabled: names the runtime-form rule" "destination must be the runtime form"

bad="$(mutate kind-business '.destinations[0].kind = "business"')"
run_cmd "$checker" "$bad"
expect_rc "kind business is rejected (health: only the operator fills the URL)" 1
expect_out_has "kind business: names the runtime-form rule" "destination must be the runtime form"

bad="$(mutate kind-other '.destinations[0].kind = "other"')"
run_cmd "$checker" "$bad"
expect_rc "a kind outside health is rejected" 1

bad="$(mutate kind-number '.destinations[0].kind = 1')"
run_cmd "$checker" "$bad"
expect_rc "a non-string kind is rejected" 1

bad="$(mutate no-kind 'del(.destinations[0].kind)')"
run_cmd "$checker" "$bad"
expect_rc "a missing kind is rejected" 1

bad="$(mutate no-registered 'del(.destinations[0].registered)')"
run_cmd "$checker" "$bad"
expect_rc "a missing registered: runtime is rejected" 1

bad="$(mutate registered-static '.destinations[0].registered = "static"')"
run_cmd "$checker" "$bad"
expect_rc "registered other than runtime is rejected" 1
expect_out_has "registered static: names the runtime-form rule" "destination must be the runtime form"

bad="$(mutate second-destination '.destinations += [{"name": "apps_platform_extra", "type": "discord", "kind": "health", "registered": "runtime"}]')"
run_cmd "$checker" "$bad"
expect_rc "a second destination is rejected" 1
expect_out_has "second destination: names the count rule" "exactly one destination"

bad="$(mutate no-destinations '.destinations = []')"
run_cmd "$checker" "$bad"
expect_rc "an empty destination list is rejected (fails closed)" 1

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
