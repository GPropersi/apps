#!/usr/bin/env bash
# yaml-subset-mem.sh: an in-memory cache in front of the yaml-subset.sh getters, for tests that query the same flattened
# file many times (the stack mutation suites). Source it instead of yaml-subset.sh (it sources that file); do not run it.
# Needs bash 4+ (associative arrays). Test-only: no production or host script sources it, so the installer payload of
# yaml-subset.sh is unchanged.
#
#   . "$here/../lib/yaml-subset-mem.sh"
#   ys_flatten < compose.yaml > flat.tsv
#   ys_load flat.tsv [other-flat.tsv ...]   # read each file once; replaces whatever was loaded before
#   ys_get flat.tsv services/traefik/image   # answered from memory, no awk
#
# The getters keep the yaml-subset.sh API and its exact output and exit status. A call is answered from memory only
# when its first argument is a file named in the last ys_load and the call has exactly two arguments; every other call
# (a file never loaded, a path holding a backslash, which awk -v would unescape, a ys_get/ys_has path awk could compare
# as a number) runs the original awk getter unchanged. ys_load snapshots the files: rewrite one and ys_load it again
# before querying it. ys_unload drops the cache. platform/lib/test_yaml_subset_mem.sh proves the two paths agree on
# every real YAML in the repo and on crafted edge cases.

_ys_mem_here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=yaml-subset.sh disable=SC1091
. "$_ys_mem_here/yaml-subset.sh"

# Keep the awk getters under new names (their exact bodies), then wrap the public names.
eval "_ys_awk_$(declare -f ys_get)"
eval "_ys_awk_$(declare -f ys_has)"
eval "_ys_awk_$(declare -f ys_list)"
eval "_ys_awk_$(declare -f ys_children)"

# Cache: _YS_MEM_IDX[<file>]=<n>; every other map is keyed "<n>|<path>" (n has no "|", so the split is unambiguous and
# the key is never empty). _YS_MEM_VAL: the value of the first line whose first field is <path> (ys_get, ys_has).
# _YS_MEM_LIST: "<v>\n" per line whose first field is <path> (ys_list, called with <path> = "<p>[]"). _YS_MEM_CH: the
# direct children of <path>, one per line, in first-seen order (ys_children).
declare -gA _YS_MEM_IDX=() _YS_MEM_VAL=() _YS_MEM_LIST=() _YS_MEM_CH=()

ys_unload() {
  _YS_MEM_IDX=()
  _YS_MEM_VAL=()
  _YS_MEM_LIST=()
  _YS_MEM_CH=()
}

# ys_load <flat-file>...: cache each file (rc 1 and nothing cached when one cannot be read).
ys_load() {
  local f n=0 line key val rest parent after child list
  local -a lines
  ys_unload
  for f in "$@"; do
    [ -f "$f" ] && [ -r "$f" ] || { ys_unload; return 1; }
    mapfile -t lines < "$f" || { ys_unload; return 1; }
    n=$((n + 1))
    _YS_MEM_IDX["$f"]="$n"
    for line in "${lines[@]}"; do
      # awk -F '\t': $1 is everything before the first tab, the value everything after it ("" when there is no tab).
      if [[ "$line" == *$'\t'* ]]; then
        key="${line%%$'\t'*}"
        val="${line#*$'\t'}"
      else
        key="$line"
        val=""
      fi
      [ -n "${_YS_MEM_VAL["$n|$key"]+x}" ] || _YS_MEM_VAL["$n|$key"]="$val"
      _YS_MEM_LIST["$n|$key"]+="$val"$'\n'
      # Every "/" in the key closes a parent: the child is what follows it up to the next "/" or "[".
      parent=""
      rest="$key"
      while [[ "$rest" == */* ]]; do
        parent="$parent${rest%%/*}"
        after="${rest#*/}"
        child="${after%%[/[]*}"
        if [ -n "$child" ]; then
          list="${_YS_MEM_CH["$n|$parent"]-}"
          [[ $'\n'"$list" == *$'\n'"$child"$'\n'* ]] || _YS_MEM_CH["$n|$parent"]="$list$child"$'\n'
        fi
        parent="$parent/"
        rest="$after"
      done
    done
  done
  return 0
}

# _ys_mem_n <file> <path>: print the cache index when the call may be answered from memory.
_ys_mem_n() {
  [ -n "${_YS_MEM_IDX["$1"]+x}" ] || return 1
  [[ "$2" != *\\* ]] || return 1
  _YS_MEM_N="${_YS_MEM_IDX["$1"]}"
}

# awk compares $1 == p numerically when both look like numbers, so a path that could be numeric keeps the awk path.
_ys_mem_numeric_like() { [[ "$1" =~ ^[[:space:]]*[-+.0-9] ]]; }

ys_get() {
  if [ "$#" -eq 2 ] && _ys_mem_n "$1" "$2" && ! _ys_mem_numeric_like "$2"; then
    [ -z "${_YS_MEM_VAL["$_YS_MEM_N|$2"]+x}" ] || printf '%s\n' "${_YS_MEM_VAL["$_YS_MEM_N|$2"]}"
    return 0
  fi
  _ys_awk_ys_get "$@"
}

ys_has() {
  if [ "$#" -eq 2 ] && _ys_mem_n "$1" "$2" && ! _ys_mem_numeric_like "$2"; then
    [ -n "${_YS_MEM_VAL["$_YS_MEM_N|$2"]+x}" ]
    return
  fi
  _ys_awk_ys_has "$@"
}

ys_list() {
  if [ "$#" -eq 2 ] && _ys_mem_n "$1" "$2"; then
    printf '%s' "${_YS_MEM_LIST["$_YS_MEM_N|$2[]"]-}"
    return 0
  fi
  _ys_awk_ys_list "$@"
}

ys_children() {
  if [ "$#" -eq 2 ] && _ys_mem_n "$1" "$2"; then
    printf '%s' "${_YS_MEM_CH["$_YS_MEM_N|$2"]-}"
    return 0
  fi
  _ys_awk_ys_children "$@"
}
