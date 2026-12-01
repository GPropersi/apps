#!/usr/bin/env bash
# Mocked test: the capacity numbers in platform/status/limits.go and the docs that quote them must agree. Each doc carries
# one `<!-- limits-doc: Name=value ... -->` marker naming the limits.go constants it quotes. Checked both ways: every
# marker value equals the limits.go value (and the prose quotes it), and every marker entry is a known constant in the doc
# that owns it with the limits.go value. The quoted set is the three constants in `quoted`. A failure names the constant
# and the two numbers.
# SC1091: sourced by relative path.
# shellcheck disable=SC1091
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=../test/lib.sh
. "$here/../test/lib.sh"

limits="${LIMITS_GO:-$here/limits.go}"
reg_doc="${REGISTRY_README:-$here/../registry/README.md}"
data_doc="${DATA_README:-$here/../data/README.md}"

# The capacity constants the docs must quote.
quoted=(AppNearCapPct PgBouncerApps PgBouncerConnPct)

# go_val <name>: the integer a constant is set to in limits.go (empty when absent).
go_val() { sed -n "s/^[[:space:]]*$1[[:space:]]*=[[:space:]]*\([0-9][0-9]*\)\([[:space:]].*\)\{0,1\}$/\1/p" "$limits" | head -n 1; }

# Neither helper below lets a reader exit before its writer is done (no `head -n 1`, no `grep -q` at the end of a pipe):
# under pipefail the writer then dies on a broken pipe and the pipeline fails even though it matched, which CI hit as a
# different assertion failing each run.
# doc_marker <file> <name>: the value the file's limits-doc marker gives <name> (empty when absent).
doc_marker() { grep -o "<!-- limits-doc:[^>]*-->" "$1" | grep -o "\\b$2=[0-9]*" | sed -n 1p | cut -d= -f2; }

# prose <file> <regex> : the doc's prose (marker lines excluded) matches.
prose() { grep -v "limits-doc:" "$1" | grep -E "$2" > /dev/null; }

for f in "$limits" "$reg_doc" "$data_doc"; do
  [ -f "$f" ] || { echo "FAIL: missing $f"; exit 1; }
done

declare -A prose_re=(
  [AppNearCapPct]="[^0-9]#VAL#% or more of its cap"
  [PgBouncerApps]="at #VAL# apps"
  [PgBouncerConnPct]="[^0-9]#VAL#% of \`max_connections\`"
)
declare -A doc_of=(
  [AppNearCapPct]="$reg_doc"
  [PgBouncerApps]="$data_doc"
  [PgBouncerConnPct]="$data_doc"
)

for name in "${quoted[@]}"; do
  want="$(go_val "$name")"
  expect_eq "$name is set in limits.go" "$([ -n "$want" ] && echo yes || echo no)" yes
  doc="${doc_of[$name]}"
  got="$(doc_marker "$doc" "$name")"
  expect_eq "$name: limits.go says ${want:-?}, $(basename "$(dirname "$doc")")/README.md marker says ${got:-none}" "$got" "$want"
  re="${prose_re[$name]//#VAL#/$want}"
  if prose "$doc" "$re"; then _pass; else _fail "$name: the prose of $doc does not quote $want (pattern: $re)"; fi
done

# Reverse direction: every Name=value a marker quotes is a known constant, sits in the doc that owns it, and equals limits.go.
# A new constant a doc starts quoting must be added to `quoted`, `prose_re` and `doc_of` above.
for doc in "$reg_doc" "$data_doc"; do
  while IFS= read -r pair; do
    [ -n "$pair" ] || continue
    n="${pair%%=*}"
    v="${pair#*=}"
    if [ -z "${doc_of[$n]:-}" ]; then _fail "$doc quotes $n, which is not a known capacity constant"; continue; fi
    expect_eq "$n is quoted in $(basename "$(dirname "${doc_of[$n]}")")/README.md, not $(basename "$(dirname "$doc")")/README.md" "$doc" "${doc_of[$n]}"
    expect_eq "$n: marker says $v, limits.go says $(go_val "$n")" "$v" "$(go_val "$n")"
  done < <(grep -o "<!-- limits-doc:[^>]*-->" "$doc" | sed 's/<!-- limits-doc://; s/-->//' | tr ' ' '\n')
done

t_finish
