#!/usr/bin/env bash
# check-call-fixtures.sh: the request-body fixture contract `make lint` enforces (and `make host-test ... up` checks before it
# ships anything). Each problem prints `<path>: <reason>` on stdout and the script exits 1 (2 on usage).
#
#   platform/lint/check-call-fixtures.sh [--root DIR] [--app NAME]
#
# For every tracked file under apps/<app>/testdata/calls/ (only that app with --app):
#   1. it is `<name>.json` directly in that directory, name ^[a-z][a-z0-9-]{0,31}$, a regular file and not a symlink;
#   2. it is 1-4096 bytes with no NUL byte and is valid JSON (NaN and Infinity are refused);
#   3. every address in it is on @example.test (the repo is public: no real address);
#   4. an app has at most 64 of them (the 65th and later are reported).
set -uo pipefail

root=""
only_app=""
while [ $# -gt 0 ]; do
  case "$1" in
    --root) [ $# -ge 2 ] || { echo "missing value for --root" >&2; exit 2; }; root="$2"; shift 2 ;;
    --app) [ $# -ge 2 ] || { echo "missing value for --app" >&2; exit 2; }; only_app="$2"; shift 2 ;;
    -h | --help) sed -n '2,13p' "$0"; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
[ -n "$root" ] || root="$(git rev-parse --show-toplevel)" || exit 2
if [ -n "$only_app" ] && ! [[ "$only_app" =~ ^[a-z][a-z0-9-]{1,30}$ ]]; then
  echo "invalid --app: $only_app" >&2
  exit 2
fi

readonly NAME_RE='^[a-z][a-z0-9-]{0,31}\.json$'
readonly MAX_BYTES=4096
readonly MAX_FILES=64

problems=0
problem() {
  echo "$1: $2"
  problems=$((problems + 1))
}

# check_json <file>: strict parse (NaN, Infinity and -Infinity are refused). Every decoded string and key is scanned for an
# address (so a @ escape cannot hide one). Prints the offending address and returns 3 on a non-@example.test one,
# returns 1 when the file is not valid JSON, 0 otherwise.
check_json() {
  python3 -I -c '
import json, re, sys
def refuse(c):
    raise ValueError(c)
try:
    with open(sys.argv[1], encoding="utf-8") as f:
        doc = json.load(f, parse_constant=refuse)
except Exception:
    sys.exit(1)
def strings(v):
    if isinstance(v, str):
        yield v
    elif isinstance(v, list):
        for x in v:
            yield from strings(x)
    elif isinstance(v, dict):
        for k, x in v.items():
            yield k
            yield from strings(x)
for s in strings(doc):
    for m in re.finditer(r"@([^@]{0,40})", s):
        if not re.match(r"example\.test(?![\w.-])", m.group(1), re.I):
            print("@" + m.group(1)[:20].replace("\n", " "))
            sys.exit(3)
' "$1" 2> /dev/null
}

declare -A count=()
pathspec="apps/${only_app:-*}/testdata/calls/*"
# The tracked list is read first: a git failure (bad --root) must fail closed, not pass on zero fixtures.
listing="$(mktemp)" || exit 2
trap 'rm -f "$listing"' EXIT
git -C "$root" ls-files -z -- "$pathspec" > "$listing" || { echo "check-call-fixtures: git ls-files failed in $root" >&2; exit 2; }
while IFS= read -r -d '' rel; do
  [ -n "$rel" ] || continue
  rest="${rel#apps/}"
  app="${rest%%/*}"
  base="${rel#apps/"$app"/testdata/calls/}"
  count[$app]=$((${count[$app]:-0} + 1))
  if [ "${count[$app]}" -gt "$MAX_FILES" ]; then
    problem "$rel" "more than $MAX_FILES fixtures for $app"
  fi
  if ! [[ "$base" =~ $NAME_RE ]]; then
    problem "$rel" "bad fixture file name (want <name>.json, name ^[a-z][a-z0-9-]{0,31}\$, directly in testdata/calls/)"
    continue
  fi
  f="$root/$rel"
  if [ -L "$f" ]; then
    problem "$rel" "is a symlink"
    continue
  fi
  if [ ! -f "$f" ]; then
    problem "$rel" "is tracked but missing or not a regular file"
    continue
  fi
  size="$(wc -c < "$f")"
  size="${size//[[:space:]]/}"
  if [ "$size" -lt 1 ] || [ "$size" -gt "$MAX_BYTES" ]; then
    problem "$rel" "is $size bytes (must be 1-$MAX_BYTES)"
    continue
  fi
  clean="$(tr -d '\000' < "$f" | wc -c)"
  clean="${clean//[[:space:]]/}"
  if [ "$clean" -ne "$size" ]; then
    problem "$rel" "contains a NUL byte"
    continue
  fi
  jrc=0
  found="$(check_json "$f")" || jrc=$?
  case "$jrc" in
    0) ;;
    3) problem "$rel" "contains an address other than @example.test (found '$found')" ;;
    *) problem "$rel" "is not valid JSON" ;;
  esac
done < "$listing"

[ "$problems" -eq 0 ] || exit 1
exit 0
