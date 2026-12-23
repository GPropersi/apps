#!/usr/bin/env bash
# Proves yaml-subset-mem.sh's in-memory getters answer exactly like the awk getters of yaml-subset.sh: for every YAML
# in platform/, apps/ and templates/ that flattens, and for crafted flattened files (duplicate keys, empty values, list
# order, nested children, lines without a tab, numeric-looking keys, odd slashes, no trailing newline), every getter is
# called on every key, every parent path and a set of missing paths, and stdout plus exit status must be byte-identical.
# A corrupted cache must be caught, so the comparison cannot pass vacuously.
# SC1091: sourced by relative path. SC2016: a crafted key holds a literal $x on purpose.
# shellcheck disable=SC1091,SC2016
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=../test/lib.sh
. "$here/../test/lib.sh"
# shellcheck source=yaml-subset-mem.sh
. "$here/yaml-subset-mem.sh"
root="$(cd "$here/../.." && pwd)"

t_init

# Paths queried on every file besides its own keys and parents: missing, empty, numeric-looking, backslashed, odd.
extra_paths=("" nope services services/nope "/" "a/" a l s "s[1]" "1" "01" "1.0" "-1" "+inf" " x" "x y" 'a\b' 'a\tb' "*" "@" "a|b" "k" "q")

# query_paths <flat>: every key, every prefix ending before a "/" (a parent), each list key without "[]", the extras.
query_paths() {
  local key rest parent
  local -A seen=()
  QP=()
  while IFS= read -r key || [ -n "$key" ]; do
    key="${key%%$'\t'*}"
    [ -n "${seen["_$key"]+x}" ] || { seen["_$key"]=1; QP+=("$key"); }
    [[ "$key" == *"[]" ]] && { parent="${key%"[]"}"; [ -n "${seen["_$parent"]+x}" ] || { seen["_$parent"]=1; QP+=("$parent"); }; }
    parent=""
    rest="$key"
    while [[ "$rest" == */* ]]; do
      parent="$parent${rest%%/*}"
      [ -n "${seen["_$parent"]+x}" ] || { seen["_$parent"]=1; QP+=("$parent"); }
      parent="$parent/"
      rest="${rest#*/}"
    done
  done < "$1"
  for key in "${extra_paths[@]}"; do
    [ -n "${seen["_$key"]+x}" ] || { seen["_$key"]=1; QP+=("$key"); }
  done
}

# compare_file <label> <flat>: load it, compare all four getters on every query path; sets CMP_N and CMP_BAD.
compare_file() {
  local label="$1" flat="$2" p g a m
  CMP_N=0
  CMP_BAD=()
  query_paths "$flat"
  for p in "${QP[@]}"; do
    for g in get has list children; do
      a="$("_ys_awk_ys_$g" "$flat" "$p"; printf 'rc=%s' "$?")"
      m="$("ys_$g" "$flat" "$p"; printf 'rc=%s' "$?")"
      CMP_N=$((CMP_N + 1))
      [ "$a" = "$m" ] || CMP_BAD+=("$label: ys_$g '$p'")
    done
  done
}

# check_file <label> <flat>: compare_file and record one pass, or one failure naming the first differing queries.
check_file() {
  ys_load "$2" || { _fail "$1: ys_load failed"; return; }
  compare_file "$1" "$2"
  TOTAL=$((TOTAL + CMP_N))
  if [ "${#CMP_BAD[@]}" -eq 0 ]; then _pass; else _fail "$1: in-memory getters differ from awk (${#CMP_BAD[@]} of $CMP_N)" "${CMP_BAD[*]:0:5}"; fi
}

TOTAL=0

# ---- every real YAML that flattens ----

real=0
while IFS= read -r -d '' y; do
  flat="$T_TMP/real-$real.tsv"
  ys_flatten < "$y" > "$flat" 2> /dev/null || continue
  real=$((real + 1))
  check_file "${y#"$root"/}" "$flat"
done < <(find "$root/platform" "$root/apps" "$root/templates" -path '*/node_modules' -prune -o \( -name '*.yaml' -o -name '*.yml' \) -type f -print0 | LC_ALL=C sort -z)
# The six platform stack files and the app.yaml files must all be covered (a find that silently matches nothing fails).
if [ "$real" -ge 10 ]; then _pass; else _fail "at least 10 real YAML files flatten and are compared" "got $real"; fi

# ---- a crafted YAML through ys_flatten (quoted scalars, empty values, maps in lists, nested lists) ----

printf '%s\n' \
  'services:' \
  '  web:' \
  '    image: "docker.io/library/x:1.0"' \
  "    user: '1000:1000'" \
  '    empty:' \
  '    command:' \
  '      - run' \
  '      - ""' \
  '      - run' \
  '      - "-c"' \
  '    environment:' \
  '      A_FILE: /x' \
  '      B: ""' \
  '  db:' \
  '    healthcheck:' \
  '      test:' \
  '        - CMD' \
  '        - ok' \
  'http:' \
  '  routers:' \
  '    r1:' \
  '      middlewares:' \
  '        - name: m1' \
  '          opts:' \
  '            - a' \
  '        - name: m2' \
  '1.0:' \
  '  x: y' > "$T_TMP/crafted.yaml"
ys_flatten < "$T_TMP/crafted.yaml" > "$T_TMP/crafted.tsv"
expect_eq "the crafted YAML stays in the subset" "$?" 0
check_file "crafted YAML" "$T_TMP/crafted.tsv"

# ---- crafted flattened files (shapes ys_flatten never writes, so the getters are pinned on any input) ----

crafted=(
  'dup'      'a\t1\na\t2\na/b\tx\na/b\ty\na/c\t\na/b/d\tz\n'
  'lists'    'l[]\tone\nl[]\t\nl[]\tthree\nl[]\tone\nl/x[]\tq\n'
  'listmaps' 's[0]/url\tu\ns[1]/url\tv\ns[1]/x[]\tz\ns[1]/x[]\tw\ns\t\n'
  'numeric'  '1\tone\n1.0\tonepoint\n01\tzero-one\n-1\tneg\n+inf\tinf\n0x1A\thex\n1e0\texp\n'
  'notab'    'noTab\n\n\tleading\nk\tv\twith\ttabs\nk2\t\nk\tsecond\n'
  'slashes'  'a//b\tx\n/lead\ty\ntrail/\tz\na/[0]\tq\na[0]/b\tw\n//\tdd\n'
  'spaces'   ' sp\tv\nsp \tv2\nq\t "x"  \nx y/z\tw\n'
  'special'  'a|b\tv\n*\tstar\n@\tat\na]b\tv\n$x\tdollar\na\\b\tbs\nx[*]/y\tglob\n'
  'utf8'     'é/ü\tvalé\né/ü[]\tun\né\t\n'
)
for ((i = 0; i < ${#crafted[@]}; i += 2)); do
  # shellcheck disable=SC2059 # the crafted text is the format on purpose (\t and \n escapes)
  printf "${crafted[i + 1]}" > "$T_TMP/c-${crafted[i]}.tsv"
  check_file "crafted ${crafted[i]}" "$T_TMP/c-${crafted[i]}.tsv"
done
printf 'last\tv\nlast/x\tno-newline' > "$T_TMP/c-nonl.tsv"
check_file "crafted no trailing newline" "$T_TMP/c-nonl.tsv"
: > "$T_TMP/c-empty.tsv"
check_file "crafted empty file" "$T_TMP/c-empty.tsv"

# Two files loaded together are kept apart.
ys_load "$T_TMP/c-dup.tsv" "$T_TMP/c-lists.tsv"
expect_eq "two loaded files: first" "$(ys_get "$T_TMP/c-dup.tsv" a)" 1
expect_eq "two loaded files: second" "$(ys_list "$T_TMP/c-lists.tsv" l | tr '\n' ,)" "one,,three,one,"
ys_has "$T_TMP/c-lists.tsv" a
expect_eq "two loaded files: a key of one is absent from the other" "$?" 1

if [ "$TOTAL" -ge 4000 ]; then _pass; else _fail "the comparison covered at least 4000 getter calls" "got $TOTAL"; fi

# ---- the comparison catches a wrong cache (so it cannot pass vacuously) ----

flat="$T_TMP/crafted.tsv"
ys_load "$flat"
_YS_MEM_LIST["1|services/web/command[]"]="run"$'\n'"\"\""$'\n'"run"$'\n'
compare_file "dropped list item" "$flat"
expect_eq "a dropped last list item is caught" "${CMP_BAD[*]}" "dropped list item: ys_list 'services/web/command'"
ys_load "$flat"
_YS_MEM_VAL["1|services/web/user"]="0:0"
compare_file "changed value" "$flat"
expect_eq "a changed value is caught" "${CMP_BAD[*]}" "changed value: ys_get 'services/web/user'"
ys_load "$flat"
unset '_YS_MEM_VAL[1|services/db]'
compare_file "missing key" "$flat"
expect_eq "a missing key is caught by ys_get and ys_has" "${CMP_BAD[*]}" "missing key: ys_get 'services/db' missing key: ys_has 'services/db'"
ys_load "$flat"
_YS_MEM_CH["1|services"]="db"$'\n'"web"$'\n'
compare_file "child order" "$flat"
expect_eq "a reordered child list is caught" "${CMP_BAD[*]}" "child order: ys_children 'services'"

# ---- the cache is used only where it is exact ----

ys_load "$flat"
_YS_MEM_VAL["1|services/web/user"]="cached"
expect_eq "a loaded file is answered from memory" "$(ys_get "$flat" services/web/user)" cached
cp "$flat" "$T_TMP/other.tsv"
expect_eq "a file never loaded runs awk" "$(ys_get "$T_TMP/other.tsv" services/web/user)" "1000:1000"
_YS_MEM_VAL['1|a\b']="cached"
expect_eq "a backslashed path runs awk" "$(ys_get "$flat" 'a\b'; echo "rc=$?")" "rc=0"
_YS_MEM_VAL["1|1"]="cached"
# awk matches the path 1 to the key 1.0 numerically and prints from offset length("1") + 2 of "1.0<TAB>": "0<TAB>".
expect_eq "a numeric-looking path runs awk (1 matches the key 1.0 there)" "$(ys_get "$flat" 1; echo "rc=$?")" $'0\t\nrc=0'
# awk compares 1.00 with the key 1 numerically and finds it; a plain cache lookup would not (why the guard exists).
ys_load "$T_TMP/c-numeric.tsv"
expect_eq "a loaded file keeps awk's numeric match for 1.00" "$(ys_has "$T_TMP/c-numeric.tsv" 1.00; echo "rc=$?")" "rc=0"
expect_eq "a loaded file keeps awk's numeric ys_get for 1.00" "$(ys_get "$T_TMP/c-numeric.tsv" 1.00; echo "rc=$?")" $'\nrc=0'
ys_unload
expect_eq "after ys_unload awk answers again" "$(ys_get "$flat" services/web/user)" "1000:1000"
ys_load "$T_TMP/no-such-file"
expect_eq "ys_load of a missing file fails" "$?" 1
expect_eq "a failed ys_load leaves nothing cached" "${#_YS_MEM_IDX[@]}" 0

t_finish
