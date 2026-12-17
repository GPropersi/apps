#!/usr/bin/env bash
# Node pin lint. Usage: check-node.sh [--root <dir>]   (default root: the repository root)
# For every <root>/{templates,apps}/*/package.json and <root>/{templates,apps}/*/web/package.json:
#   - every dependencies, devDependencies, optionalDependencies and peerDependencies value is an exact x.y.z
#     (a prerelease or build suffix is allowed); ranges, ^, ~, *, x, >, <, ||, latest, tags, file:, git, http and npm:
#     aliases are all refused;
#   - engines.node, when present, is exact;
#   - package-lock.json exists beside it (and is not git-ignored) with lockfileVersion 3;
#   - for a root package.json (not web/): every Dockerfile in that dir has a node-base stage alias pinned with @sha256:,
#     equal to templates/go-react/Dockerfile's `web` stage ref (the equality is skipped when go-react is absent).
# Every message names the file and the offending key. Exit 1 on any finding, 2 on bad usage.
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../.." && pwd)"
while [ $# -gt 0 ]; do
  case "$1" in
    --root)
      [ $# -ge 2 ] || { echo "usage: check-node.sh [--root <dir>]" >&2; exit 2; }
      root="$(cd "$2" 2> /dev/null && pwd)" || { echo "check-node: no such directory: $2" >&2; exit 2; }
      shift 2
      ;;
    *) echo "usage: check-node.sh [--root <dir>]" >&2; exit 2 ;;
  esac
done

command -v jq > /dev/null 2>&1 || { echo "check-node: jq is required" >&2; exit 2; }

fail=0
checked=0
finding() { echo "FAIL $*"; fail=1; }

in_git=0
if [ "$(git -C "$root" rev-parse --show-toplevel 2> /dev/null)" = "$root" ]; then in_git=1; fi

alias_ref() { # <Dockerfile> <alias>
  awk -v a="$2" 'toupper($1) == "FROM" && toupper($3) == "AS" && $4 == a { print $2 }' "$1"
}

exact_re='^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$'
node_re='^node:[0-9][0-9.]*-[a-z0-9-]+@sha256:[0-9a-f]{64}$'

tpl_ref=""
ref_dockerfile="$root/templates/go-react/Dockerfile"
if [ -f "$ref_dockerfile" ]; then tpl_ref="$(alias_ref "$ref_dockerfile" web)"; fi

check_package() { # <package.json> <is-root: 1|0>
  local pj="$1" is_root="$2" d rel reld section key val lv df ref
  d="$(dirname "$pj")"
  rel="${pj#"$root"/}"
  reld="${d#"$root"/}"
  checked=$((checked + 1))

  if ! jq -e 'type == "object"' "$pj" > /dev/null 2>&1; then
    finding "$rel: not a valid JSON object"
    return
  fi

  for section in dependencies devDependencies optionalDependencies peerDependencies; do
    while IFS=$'\t' read -r key val; do
      [ -n "$key" ] || continue
      [[ "$val" =~ $exact_re ]] || finding "$rel: $section.$key '$val' is not an exact x.y.z pin"
    done < <(jq -r --arg s "$section" '(.[$s] // {}) | if type == "object" then to_entries[] | [.key, (.value | tostring)] | @tsv else empty end' "$pj")
  done

  val="$(jq -r '.engines.node // empty' "$pj")"
  if [ -n "$val" ] && ! [[ "$val" =~ $exact_re ]]; then
    finding "$rel: engines.node '$val' is not an exact x.y.z"
  fi

  if [ ! -f "$d/package-lock.json" ]; then
    finding "$reld/package-lock.json is missing beside $rel (run make app-lock)"
  else
    if [ "$in_git" = 1 ] && git -C "$root" check-ignore -q -- "$reld/package-lock.json"; then
      finding "$reld/package-lock.json is git-ignored, it must be tracked beside $rel"
    fi
    lv="$(jq -r '.lockfileVersion // empty' "$d/package-lock.json" 2> /dev/null)"
    [ "$lv" = 3 ] || finding "$reld/package-lock.json: lockfileVersion is '$lv', want 3"
  fi

  [ "$is_root" = 1 ] || return 0
  local found=0
  for df in "$d"/Dockerfile*; do
    [ -f "$df" ] || continue
    found=1
    ref="$(alias_ref "$df" node-base)"
    if ! [[ "$ref" =~ $node_re ]]; then
      finding "${df#"$root"/}: stage alias 'node-base' is missing or not pinned with @sha256: (got '$ref')"
    elif [ -n "$tpl_ref" ] && [ "$ref" != "$tpl_ref" ]; then
      finding "${df#"$root"/}: node-base ref '$ref' differs from templates/go-react's web stage '$tpl_ref'"
    fi
  done
  [ "$found" = 1 ] || finding "$reld/Dockerfile is missing (needs a pinned node-base stage alias)"
}

for pj in "$root"/templates/*/package.json "$root"/apps/*/package.json; do
  [ -f "$pj" ] || continue
  check_package "$pj" 1
done
for pj in "$root"/templates/*/web/package.json "$root"/apps/*/web/package.json; do
  [ -f "$pj" ] || continue
  check_package "$pj" 0
done

if [ "$fail" -eq 0 ]; then
  echo "check-node: ok ($checked Node project file(s))"
fi
exit "$fail"
