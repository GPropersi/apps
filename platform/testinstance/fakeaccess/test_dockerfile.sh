#!/usr/bin/env bash
# test_dockerfile.sh: offline static policy test for the fake Access issuer's Dockerfile (no docker, no network).
# Rules: every FROM image is pinned by @sha256 digest; the final stage runs as a numeric non-root USER; every COPY source
# (other than --from) exists in the module; every non-test .go file at the module root is COPYed, and COPY never names a
# directory or a wildcard (the build context stays a hand-kept list). Each rule is also proven by a mutated copy.
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
passed=0
failed=0

# policy <Dockerfile> <module dir>: prints one line per violation.
policy() {
  local df="$1" dir="$2" ref src last_user want have
  while IFS= read -r ref; do
    [[ "$ref" =~ @sha256:[0-9a-f]{64}$ ]] || echo "base image not digest-pinned: $ref"
  done < <(awk 'toupper($1) == "FROM" { for (i = 2; i <= NF; i++) if ($i !~ /^--/) { print $i; break } }' "$df")
  last_user="$(awk 'toupper($1) == "USER" { u = $2 } END { print u }' "$df")"
  [[ "$last_user" =~ ^[1-9][0-9]*(:[1-9][0-9]*)?$ ]] || echo "final USER is not a numeric non-root uid: '${last_user:-none}'"
  while IFS= read -r src; do
    case "$src" in
      *\** | *\?* | . | ./ | */) echo "COPY names a directory or wildcard: $src"; continue ;;
    esac
    [ -f "$dir/$src" ] || echo "COPY source does not exist: $src"
  done < <(awk 'toupper($1) == "COPY" && $2 !~ /^--from=/ { for (i = 2; i < NF; i++) print $i }' "$df")
  want="$(find "$dir" -maxdepth 1 -name '*.go' ! -name '*_test.go' -printf '%f\n' | LC_ALL=C sort | paste -sd' ' -)"
  have="$(awk 'toupper($1) == "COPY" && $2 ~ /\.go$/ { for (i = 2; i < NF; i++) print $i }' "$df" | LC_ALL=C sort | paste -sd' ' -)"
  [ "$want" = "$have" ] || echo "COPY names '$have' but the module's non-test sources are '$want'"
}

# expect <label> <want violations: 0 or a regex> <Dockerfile> <dir>
expect() {
  local out
  out="$(policy "$3" "$4")"
  if [ "$2" = 0 ]; then
    if [ -z "$out" ]; then passed=$((passed + 1)); else failed=$((failed + 1)); echo "FAIL: $1"; echo "$out"; fi
  elif grep -qE -- "$2" <<< "$out"; then
    passed=$((passed + 1))
  else
    failed=$((failed + 1)); echo "FAIL: $1 (wanted /$2/)"; echo "$out"
  fi
}

real="$here/Dockerfile"
[ -f "$real" ] || { echo "test_dockerfile: FAIL: $real is missing" >&2; exit 1; }
expect "the tracked Dockerfile satisfies the policy" 0 "$real" "$here"

# A throwaway module: copies of the real Go sources' names, so mutations never touch the tracked tree.
mod="$tmp/mod"
mkdir -p "$mod"
for f in "$here"/*.go; do
  case "$f" in *_test.go) ;; *) : > "$mod/$(basename "$f")" ;; esac
done
: > "$mod/go.mod"
: > "$mod/go.sum"
expect "the policy accepts the real Dockerfile over a stub module" 0 "$real" "$mod"

m="$tmp/Dockerfile.m"
sed 's/@sha256:[0-9a-f]\{64\}//' "$real" > "$m"
expect "an unpinned base image is refused" "not digest-pinned" "$m" "$mod"

sed '0,/@sha256:[0-9a-f]\{64\}/s///' "$real" > "$m"
expect "a first stage without a digest is refused" "not digest-pinned" "$m" "$mod"

sed 's/^USER .*/USER nonroot/' "$real" > "$m"
expect "a named USER is refused" "final USER is not a numeric" "$m" "$mod"

sed 's/^USER .*/USER 0:0/' "$real" > "$m"
expect "root as the USER is refused" "final USER is not a numeric" "$m" "$mod"

sed '/^USER /d' "$real" > "$m"
expect "no USER at all is refused" "final USER is not a numeric" "$m" "$mod"

sed 's/^COPY fakeaccess.go main.go/COPY fakeaccess.go main.go missing.go/' "$real" > "$m"
expect "a COPY source that does not exist is refused" "COPY source does not exist: missing.go" "$m" "$mod"

sed 's/^COPY go.mod go.sum \.\/$/COPY . .\//' "$real" > "$m"
expect "COPY of the whole context is refused" "directory or wildcard" "$m" "$mod"

sed 's/^COPY fakeaccess.go main.go/COPY fakeaccess.go/' "$real" > "$m"
expect "an uncopied non-test .go file is refused" "non-test sources" "$m" "$mod"

: > "$mod/extra.go"
expect "a new non-test .go file the Dockerfile does not COPY is refused" "non-test sources" "$real" "$mod"

echo "test_dockerfile: $passed passed, $failed failed"
[ "$failed" -eq 0 ]
