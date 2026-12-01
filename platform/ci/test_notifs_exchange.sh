#!/usr/bin/env bash
# Tests for the notifs-exchange helpers: notifs-apps.sh (only `notifs: true` apps are selected), notifs-exchange-name.sh
# (the registrar-mode name) and oidc-claims.sh (claim values decoded from a token, the token never printed).
# SC1091: sourced by relative path. SC2154: rc and out are set by run_cmd from lib.sh.
# shellcheck disable=SC1091,SC2154,SC2016
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=../test/lib.sh
. "$here/../test/lib.sh"

t_init
repo="$T_TMP/repo"
mkapp() { mkdir -p "$repo/apps/$1"; printf '%b' "$2" > "$repo/apps/$1/app.yaml"; }
mkapp on-app 'schema_version: 1\nname: on-app\nnotifs: true\nport: 8080\n'
mkapp off-app 'schema_version: 1\nname: off-app\nnotifs: false\n'
mkapp plain 'schema_version: 1\nname: plain\n'
mkapp spaced 'schema_version: 1\nnotifs:   true  \n'
mkapp trueish 'schema_version: 1\nnotifs: truely\n'
mkapp twice 'schema_version: 1\nnotifs: true\nnotifs: true\n'
mkapp nested 'schema_version: 1\njobs:\n  notifs: true\n'
mkapp quoted 'schema_version: 1\nnotifs: "true"\n'
mkdir -p "$repo/apps/no-yaml"

in_repo() { ( cd "$repo" || exit 99; "$@" ); }
apps_sh="$here/notifs-apps.sh"

run_cmd in_repo "$apps_sh" '["on-app","off-app","plain"]'
expect_rc "apps: mixed list" 0
expect_eq "apps: only the notifs: true app is kept" "$out" '["on-app"]'

run_cmd in_repo "$apps_sh" '["off-app","plain"]'
expect_rc "apps: none opted in" 0
expect_eq "apps: none opted in prints []" "$out" '[]'

run_cmd in_repo "$apps_sh" '[]'
expect_eq "apps: empty list prints []" "$out" '[]'

run_cmd in_repo "$apps_sh" '["spaced","on-app"]'
expect_eq "apps: extra spaces around true are accepted, order kept" "$out" '["spaced","on-app"]'

for n in trueish twice nested quoted no-yaml; do
  run_cmd in_repo "$apps_sh" "[\"$n\"]"
  expect_eq "apps: $n is never selected" "$out" '[]'
done

run_cmd in_repo "$apps_sh" '["missing-app"]'
expect_eq "apps: an app with no directory is dropped" "$out" '[]'

run_cmd in_repo "$apps_sh" '["on-app","Bad_Name"]'
expect_rc "apps: an invalid name is refused" 1
run_cmd in_repo "$apps_sh" 'not json'
expect_rc "apps: not JSON is refused" 1
run_cmd in_repo "$apps_sh"
expect_rc "apps: usage" 2

# the registrar-mode name
name_sh="$here/notifs-exchange-name.sh"
mkapp stem-app 'schema_version: 1\nname: stem-app\nnotifs: true\nnotifs_id: q7x2k9m3ab\ndisplay_name: Stem App\n'
mkapp no-id 'schema_version: 1\nname: no-id\nnotifs: true\n'
mkapp bad-id 'schema_version: 1\nname: bad-id\nnotifs_id: Bad-Id\n'
in_repo_name() { ( cd "$repo" || exit 99; "$name_sh" "$@" ); }
run_cmd in_repo_name platform
expect_rc "name: the platform identity needs no app.yaml" 0
expect_eq "name: the platform stem" "$out" "platform"
run_cmd in_repo_name --display-name platform
expect_eq "display: the platform display name" "$out" "Platform"
mkapp platform 'schema_version: 1\nname: platform\nnotifs_id: q7x2k9m3ac\n'
run_cmd in_repo_name platform
expect_rc "name: an apps/platform directory is refused (reserved)" 1
rm -rf "$repo/apps/platform"
run_cmd in_repo_name stem-app
expect_rc "name: simple" 0
expect_eq "name: the stem, not the name" "$out" "q7x2k9m3ab"
run_cmd in_repo_name no-id
expect_rc "name: no notifs_id is refused, never the name" 1
run_cmd in_repo_name bad-id
expect_rc "name: an invalid notifs_id is refused" 1
run_cmd in_repo_name missing-app
expect_rc "name: an unknown app is refused" 1
run_cmd in_repo_name 'Bad Name'
expect_rc "name: refused name" 1
run_cmd in_repo_name a
expect_rc "name: too short" 1
run_cmd in_repo_name
expect_rc "name: usage" 2
run_cmd in_repo_name --display-name stem-app
expect_rc "display: explicit display_name" 0
expect_eq "display: the display_name" "$out" "Stem App"
run_cmd in_repo_name --display-name no-id
expect_rc "display: falls back to the name" 0
expect_eq "display: the name" "$out" "no-id"
mkapp bad-display 'schema_version: 1\nname: bad-display\ndisplay_name: "a\\rb"\n'
run_cmd in_repo_name --display-name bad-display
expect_rc "display: a control character is refused" 1
run_cmd in_repo_name --display-name missing-app
expect_rc "display: an unknown app is refused" 1
run_cmd in_repo_name --display-name
expect_rc "display: usage" 2

# the workflow hands the action both the stem and the display name
wf="$here/../../.github/workflows/notifs-exchange.yml"
expect_eq "workflow: the action's name input is the stem output" "$(grep -c 'name: \${{ steps.name.outputs.name }}' "$wf")" "1"
expect_eq "workflow: the action's display_name input is the display output" "$(grep -c 'display_name: \${{ steps.name.outputs.display }}' "$wf")" "1"
expect_eq "workflow: the platform manifest path is passed for the platform target only" "$(grep -c "manifest: \${{ matrix.app == 'platform' && 'platform/notifs/manifest.json' || '' }}" "$wf")" "1"
expect_eq "workflow: the apply input follows platform-apply" "$(grep -c "apply: \${{ inputs.platform-apply && 'true' || 'false' }}" "$wf")" "1"
expect_eq "workflow: the action is pinned to the Step 1 SHA" "$(grep -c 'notifs-app@53d5a76e4176be7073c7a2c04d5611e9bb45c278' "$wf")" "1"
expect_eq "workflow: the webhook env is an inert marker, not a secret" "$(grep -c 'PLATFORM_DISCORD_WEBHOOK: not-the-webhook' "$wf")" "1"
expect_eq "workflow: a platform apply is gated on destination-ready" "$(grep -c 'DESTINATION_READY: \${{ inputs.destination-ready }}' "$wf")" "1"
expect_eq "workflow: the destination preflight runs before the exchange" "$(awk '/Require the hub destination/{p=NR} /id: notifs/{e=NR} END{print (p>0 && p<e) ? "ok" : "bad"}' "$wf")" "ok"
expect_eq "workflow: still manual-only" "$(grep -cE '^  (push|pull_request|schedule|pull_request_target):' "$wf")" "0"

# the claims
claims_sh="$here/oidc-claims.sh"
b64url() { base64 -w0 | tr '+/' '-_' | tr -d '='; }
payload='{"workflow_ref":"owner/apps/.github/workflows/notifs-exchange.yml@refs/heads/main","ref":"refs/heads/main","environment":"production","sub":"repo:owner/apps:environment:production","extra":"~~~???>>>"}'
token="$(printf '{"alg":"RS256"}' | b64url).$(printf '%s' "$payload" | b64url).c2lnbmF0dXJl"

run_cmd "$claims_sh" <<< "$token"
expect_rc "claims: valid token" 0
expect_out_has "claims: workflow_ref" "workflow_ref=owner/apps/.github/workflows/notifs-exchange.yml@refs/heads/main"
expect_out_has "claims: ref" "ref=refs/heads/main"
expect_out_has "claims: environment" "environment=production"
expect_out_lacks "claims: the token is never printed" "$token"
expect_out_lacks "claims: nothing beyond the three claims" "sub="

none="$(printf '{"alg":"RS256"}' | b64url).$(printf '{"sub":"x"}' | b64url).c2ln"
run_cmd "$claims_sh" <<< "$none"
expect_rc "claims: missing claims print empty values" 0
expect_out_has "claims: empty environment" "environment="

run_cmd "$claims_sh" <<< "not-a-jwt"
expect_rc "claims: not a JWT" 1
run_cmd "$claims_sh" <<< "a.b.c"
expect_rc "claims: a payload that is not JSON" 1
run_cmd "$claims_sh" <<< ""
expect_rc "claims: empty input" 1
run_cmd "$claims_sh" extra
expect_rc "claims: usage" 2

t_finish
