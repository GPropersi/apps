#!/usr/bin/env bash
# Prewarm: `prewarm.sh <target>...` with targets `images` and `go`, run once by run.sh before the test files fan out, so
# the files do not each pull the same images or download the same Go toolchain at the same moment.
#   images: when `docker info` succeeds, pull (3 at a time, `timeout 300` each) every image pinned in the data, jobs and
#           ingress compose files (read with platform/lib/yaml-subset.sh) and the FROM images of the jobs Dockerfiles,
#           skipping any that `docker image inspect` finds already present and any reference with a variable in it
#           (the locally built runner image). The go-react and go-htmx template Dockerfiles add the node, sqlc, golang and
#           distroless images, and the fastapi-react and flask template Dockerfiles add the python and uv images, and the node-hono template Dockerfile adds only the node image (its node-base, deps, node-dev and build aliases are never pulled) (the `sqlc` stage exists so test_sqlc.sh and this list share one pin).
#   go:     source platform/jobs/go-env.sh in a subshell, which downloads the pinned toolchain into the module cache. When
#           that succeeds, run `go mod download` (`timeout 300` each) in every directory PREWARM_GO_MODULES names
#           (root-relative, space-separated, set by run.sh; a name with no go.mod is skipped and logged), up to
#           PREWARM_GO_ATTEMPTS tries each (default 3) with PREWARM_GO_RETRY_SLEEP seconds between them (default 5), so a
#           proxy hiccup (`stream error: ... INTERNAL_ERROR`) is retried here instead of failing every file that builds it.
# One line per item: `prewarm: <item> rc=<n> <secs>s`, followed on failure by `: <error text>` (the item is the image
# reference, `go`, or `go-mod <dir> attempt <n>/<max>`). A failure is logged and never fails the run: prewarm always
# exits 0, so the tests' own pull, skip, download or REQUIRE_DOCKER failure still decides.
set -uo pipefail
# $EPOCHREALTIME honors the locale radix; force "." so now_us can split it.
export LC_NUMERIC=C

here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../.." && pwd)"
work="$(mktemp -d)" || { echo "prewarm: cannot create a scratch directory" >&2; exit 0; }
trap 'rm -rf -- "$work"' EXIT

want_images=0 want_go=0
for t in "$@"; do
  case "$t" in
    images) want_images=1 ;;
    go) want_go=1 ;;
    *) echo "prewarm: unknown target '$t' (ignored)" >&2 ;;
  esac
done

# report <item> <rc> <start-us> <error-file>: the per-item log line, written in one printf so concurrent items never mix.
now_us() { local t="$EPOCHREALTIME"; echo "$((10#${t%.*}${t#*.}))"; }
report() {
  local item="$1" rc="$2" start="$3" errf="$4" us secs msg=""
  us=$(($(now_us) - start))
  secs="$((us / 1000000)).$((us % 1000000 / 100000))"
  if [ "$rc" -ne 0 ] && [ -s "$errf" ]; then
    msg=": $(tr '\n' ' ' < "$errf" | cut -c 1-400)"
  fi
  printf 'prewarm: %s rc=%s %ss%s\n' "$item" "$rc" "$secs" "$msg"
}

# image_refs: every image reference to pull, one per line, sorted and unique.
image_refs() {
  local f flat df
  # shellcheck disable=SC1091  # sourced by a computed path
  source "$root/platform/lib/yaml-subset.sh" || return 1
  for f in data jobs ingress; do
    flat="$work/flat.$f"
    if ! ys_flatten < "$root/platform/$f/compose.yaml" > "$flat"; then
      echo "prewarm: cannot read platform/$f/compose.yaml" >&2
      continue
    fi
    awk -F'\t' '$1 ~ /^services\/[^\/]+\/image$/ { print $2 }' "$flat"
  done
  for df in "$root/platform/jobs/Dockerfile" "$root/templates/go-react/Dockerfile" "$root/templates/go-htmx/Dockerfile" "$root/templates/fastapi-react/Dockerfile" "$root/templates/flask/Dockerfile" "$root/templates/node-hono/Dockerfile"; do
    [ -f "$df" ] || continue
    # FROM [--platform=x] <ref> [AS <alias>]; a later FROM that names an earlier alias is not an image.
    awk '
      toupper($1) == "FROM" {
        i = 2
        while (i <= NF && $i ~ /^--/) i++
        ref = $i
        if (!(ref in alias) && ref != "scratch") print ref
        if (toupper($(i + 1)) == "AS") alias[$(i + 2)] = 1
      }' "$df"
  done
}

pull_one() { # <ref>: pull unless present
  local ref="$1" start rc errf
  if docker image inspect "$ref" > /dev/null 2>&1; then return 0; fi
  start="$(now_us)"
  errf="$work/pull.$$.${RANDOM}"
  timeout 300 docker pull "$ref" > "$errf" 2>&1
  rc=$?
  report "$ref" "$rc" "$start" "$errf"
}

prewarm_images() {
  local errf ref refs pid pulls=() live=()
  errf="$work/images.err"
  if ! docker info > "$errf" 2>&1; then
    echo "prewarm: images rc=0 0.0s skipped, docker info failed: $(tr '\n' ' ' < "$errf" | cut -c 1-200)"
    return 0
  fi
  refs="$(image_refs 2> "$work/refs.err" | grep -v '[$]' | LC_ALL=C sort -u)"
  if [ -s "$work/refs.err" ]; then cat -- "$work/refs.err"; fi
  # At most 3 pulls at a time. Count only the pull PIDs (not `jobs -rp`), so the background go prewarm never takes a slot.
  for ref in $refs; do
    while :; do
      live=()
      for pid in "${pulls[@]}"; do
        if kill -0 "$pid" 2> /dev/null; then live+=("$pid"); fi
      done
      pulls=("${live[@]}")
      [ "${#pulls[@]}" -lt 3 ] && break
      wait -n || true
    done
    pull_one "$ref" &
    pulls+=("$!")
  done
  wait
}

prewarm_go() {
  local start rc errf
  start="$(now_us)"
  errf="$work/go.err"
  # shellcheck disable=SC2016  # the inner bash expands $1, the go-env.sh path
  timeout 600 bash -c '. "$1"' _ "$root/platform/jobs/go-env.sh" > "$errf" 2>&1
  rc=$?
  report "go" "$rc" "$start" "$errf"
  # Without the pinned toolchain every download would fail the same way; the tests report that themselves.
  [ "$rc" -eq 0 ] || return 0
  prewarm_go_modules
}

# prewarm_go_modules: `go mod download` in each PREWARM_GO_MODULES directory, one at a time, retried per module.
prewarm_go_modules() {
  local m n start rc errf max pause
  max="${PREWARM_GO_ATTEMPTS:-3}"
  pause="${PREWARM_GO_RETRY_SLEEP:-5}"
  for m in ${PREWARM_GO_MODULES:-}; do
    if [ ! -f "$root/$m/go.mod" ]; then
      echo "prewarm: go-mod $m rc=0 0.0s skipped, no go.mod"
      continue
    fi
    errf="$work/gomod.err"
    for ((n = 1; n <= max; n++)); do
      start="$(now_us)"
      # shellcheck disable=SC2016  # the inner bash expands $1, the go-env.sh path
      (cd "$root/$m" && timeout 300 bash -c '. "$1" && go mod download' _ "$root/platform/jobs/go-env.sh") > "$errf" 2>&1
      rc=$?
      report "go-mod $m attempt $n/$max" "$rc" "$start" "$errf"
      [ "$rc" -eq 0 ] && break
      [ "$n" -lt "$max" ] && sleep "$pause"
    done
  done
}

if [ "$want_go" -eq 1 ]; then prewarm_go & fi
if [ "$want_images" -eq 1 ]; then prewarm_images; fi
wait
exit 0
