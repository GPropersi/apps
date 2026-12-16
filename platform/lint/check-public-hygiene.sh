#!/usr/bin/env bash
# check-public-hygiene.sh — fail when a tracked file looks like it leaks a secret or personal data.
#
# This repo is PUBLIC: no secrets, tokens, keys, tailnet names, ssh-scheme URLs or IP addresses, ever.
# Scans every tracked text file (git ls-files) and reports `FAIL <file>[:<line>] <rule>`; it never
# prints the matched text, so a leak is not copied into CI logs. Exit 1 on any finding.
#
# Allowlist (platform/lint/hygiene-allow.txt): one exact `<path> <rule>` pair per line, '#' comments.
# No wildcards, so an entry excuses exactly one rule in exactly one file. The single narrow glob exception is
# is_test_leaf_key below: the test-only node-hono TLS leaf key, for the private-key and tracked-key-file rules only.
#
# Usage: check-public-hygiene.sh [--root DIR] [--allow FILE]
set -euo pipefail

root=""
allow=""
while [ $# -gt 0 ]; do
  case "$1" in
    --root) [ $# -ge 2 ] || { echo "missing value for --root" >&2; exit 2; }; root="$2"; shift 2 ;;
    --allow) [ $# -ge 2 ] || { echo "missing value for --allow" >&2; exit 2; }; allow="$2"; shift 2 ;;
    -h|--help) sed -n '2,12p' "$0"; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

[ -n "$root" ] || root="$(git rev-parse --show-toplevel)"
cd "$root"
[ -n "$allow" ] || allow="$root/platform/lint/hygiene-allow.txt"

rule_names=(github-token github-pat aws-key slack-token private-key tailnet-name ssh-url tailscale-key cloudflare-token webhook-url ipv6)
rule_regexes=(
  'gh[pousr]_[A-Za-z0-9]{20,}'
  'github_pat_[A-Za-z0-9_]{20,}'
  'AKIA[0-9A-Z]{16}'
  'xox[bp]-[A-Za-z0-9-]{10,}'
  '-----BEGIN [A-Z ]*PRIVATE KEY-----'
  '[A-Za-z0-9-]+\.[Tt][Ss]\.[Nn][Ee][Tt]'
  'ssh:[/][/]'
  'tskey-(auth|client|api)-[A-Za-z0-9-]{10,}'
  'cfut_[A-Za-z0-9]{20,}'
  '(discord(app)?[.]com/api/webhooks/|hooks[.]slack[.]com/services/)'
  '([0-9A-Fa-f]{1,4}:){4,}[0-9A-Fa-f]{1,4}'
)

failures=0

is_allowed() {
  [ -f "$allow" ] && grep -qxF -- "$1 $2" "$allow"
}

# The one glob exception: the committed test-only TLS leaf key of the node-hono template and of every app scaffolded
# from it (its CA is never trusted outside a test child process; see templates/node-hono/appplatform/testdata/pki/NOTE.txt).
# It excuses only the private-key and tracked-key-file rules, only for exactly this path, and under apps/ only when
# the app's app.yaml says `template: node-hono`.
is_test_leaf_key() {
  case "$1" in
    templates/node-hono/appplatform/testdata/pki/leaf.key) return 0 ;;
    apps/*/appplatform/testdata/pki/leaf.key)
      local app="${1#apps/}"
      app="${app%%/*}"
      # `*` in a case pattern also matches `/`: require exactly one directory between apps/ and appplatform/.
      [ "$1" = "apps/$app/appplatform/testdata/pki/leaf.key" ] || return 1
      [ ! -L "$1" ] || return 1
      [ -f "apps/$app/app.yaml" ] && grep -qE '^template:[[:space:]]*node-hono[[:space:]]*$' "apps/$app/app.yaml"
      return ;;
  esac
  return 1
}

report() {
  # $1 file, $2 rule, $3 line-number prefix (may be empty)
  if is_allowed "$1" "$2"; then
    return 0
  fi
  case "$2" in
    private-key|tracked-key-file) if is_test_leaf_key "$1"; then return 0; fi ;;
  esac
  echo "FAIL $1${3:+:$3} $2"
  failures=$((failures + 1))
}

while IFS= read -r -d '' file; do
  [ -f "$file" ] || continue

  case "$file" in
    *.pem|*.key|*.p12|*.pfx|*.tfstate|*.tfstate.backup|id_rsa|id_rsa.*|id_ed25519|id_ed25519.*|id_ecdsa|*/id_rsa|*/id_rsa.*|*/id_ed25519|*/id_ed25519.*|*/id_ecdsa|credentials.json|*/credentials.json) report "$file" tracked-key-file "" ;;
  esac
  case "$file" in
    .env.example|.env.sample|*/.env.example|*/.env.sample) ;;
    .env|.env.*|*/.env|*/.env.*) report "$file" tracked-env "" ;;
  esac

  for i in "${!rule_names[@]}"; do
    while IFS=: read -r lineno _; do
      [ -n "$lineno" ] && report "$file" "${rule_names[$i]}" "$lineno"
    done < <(grep -InE -e "${rule_regexes[$i]}" -- "$file" || true)
  done

  # Any IPv4 literal except loopback / 0.0.0.0 (private LAN addresses are personal data too).
  while IFS=: read -r lineno _; do
    [ -n "$lineno" ] && report "$file" ipv4 "$lineno"
  done < <(grep -InoE '([0-9]{1,3}\.){3}[0-9]{1,3}' -- "$file" \
    | grep -vE '^[0-9]+:(127\.[0-9.]+|0\.0\.0\.0)$' || true)
done < <(git ls-files -z)

if [ "$failures" -gt 0 ]; then
  echo "public-hygiene: $failures finding(s). This repo is public; remove the data or add an exact allowlist entry." >&2
  exit 1
fi
echo "public-hygiene: OK"
