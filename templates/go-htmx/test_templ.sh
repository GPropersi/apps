#!/usr/bin/env bash
# test-class: heavy
# test_templ.sh: the committed templ output (*_templ.go) equals what the pinned generator makes from the .templ files,
# and the .templ sources keep the safety rules: no templ.Raw, no placeholder literal, no import of a module package
# (views are pure: handlers map data into view models). The generator is the one pinned by go.mod's `tool` directive
# and run with the forced toolchain from platform/jobs/GO_VERSION. Fix drift with `make app-templ TEMPLATE=go-htmx`
# (or APP=<name> in a scaffolded app).
#
# Fails, never skips, when Go is missing.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"

# shellcheck source=../../platform/jobs/go-env.sh disable=SC1091
. "$here/../../platform/jobs/go-env.sh" || { echo "test_templ: FAIL: the pinned Go toolchain is not usable" >&2; exit 1; }

fail=0

# The placeholder is built from split strings so this file never holds it as one literal (a scaffold would refuse it).
placeholder="tmpl""gohtmx"

mapfile -t sources < <(find "$here" -name '*.templ' -not -path '*/node_modules/*' | sort)
if [ "${#sources[@]}" -eq 0 ]; then
  echo "FAIL: test_templ: no .templ files found under $here"
  exit 1
fi

for f in "${sources[@]}"; do
  rel="${f#"$here"/}"
  if grep -n 'templ\.Raw' "$f" > /dev/null; then
    echo "FAIL: test_templ: $rel uses templ.Raw (user or DB values must stay escaped)"
    fail=1
  fi
  if grep -n "$placeholder" "$f" > /dev/null; then
    echo "FAIL: test_templ: $rel contains the placeholder literal"
    fail=1
  fi
  if grep -nE '"github\.com/gpropersi/' "$f" > /dev/null || grep -nE '^\s*(import\s+)?"[^"]*/internal/' "$f" > /dev/null; then
    echo "FAIL: test_templ: $rel imports a module package (views import no module packages)"
    fail=1
  fi
done

tmp="$(mktemp -d)"
trap 'rm -rf -- "$tmp"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

# Regenerate in a temp copy (the working tree is never written) and compare every *_templ.go file both ways.
cp -R "$here/." "$tmp/"
find "$tmp" -name '*_templ.go' -delete
if ! (cd "$tmp" && go tool templ generate > "$tmp/generate.log" 2>&1); then
  echo "FAIL: test_templ: templ generate failed"
  tail -n 40 "$tmp/generate.log"
  exit 1
fi

while IFS= read -r f; do
  rel="${f#"$here"/}"
  if [ ! -f "$tmp/$rel" ]; then
    echo "FAIL: test_templ: $rel is committed but no .templ file produces it (run: make app-templ)"
    fail=1
  elif ! diff -q "$f" "$tmp/$rel" > /dev/null; then
    echo "FAIL: test_templ: $rel is stale (run: make app-templ TEMPLATE=go-htmx, or APP=<name> in an app)"
    diff -u "$f" "$tmp/$rel" | head -n 30 || true
    fail=1
  fi
done < <(find "$here" -name '*_templ.go' -not -path '*/node_modules/*' | sort)

while IFS= read -r f; do
  rel="${f#"$tmp"/}"
  if [ ! -f "$here/$rel" ]; then
    echo "FAIL: test_templ: $rel would be generated but is not committed (run: make app-templ)"
    fail=1
  fi
done < <(find "$tmp" -name '*_templ.go' | sort)

if [ "$fail" -ne 0 ]; then
  exit 1
fi
echo "test_templ: ${#sources[@]} template file(s) in sync, 0 failed"
