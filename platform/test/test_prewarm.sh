#!/usr/bin/env bash
# Contract tests for prewarm.sh and for how run.sh calls it, with PATH-stub docker and go and no network: a failing pull or
# a failing go-env.sh is logged and never fails the run, the set of pulled references is exactly what the compose files
# and Dockerfiles pin, an image that is already present is not pulled, a module download is retried and never fatal, and
# run.sh calls prewarm only for the targets the selected files need, with the selected files' Go modules (and not at all
# without a prewarm.sh, or inside a nested runner).
# SC1091: sourced by relative path. SC2154: rc and out are set by run_cmd from lib.sh. SC2016: the stub bodies are
# single-quoted on purpose.
# shellcheck disable=SC1091,SC2154,SC2016
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=lib.sh
. "$here/lib.sh"
# shellcheck source=../lib/yaml-subset.sh
. "$here/../lib/yaml-subset.sh"
jobs_dir="$here/../jobs"
data_dir="$here/../data"
ingress_dir="$here/../ingress"

t_init

# ENVU (from lib.sh) clears the outer runner/hostq/knob variables for every scratch run.

# --- The expected image set, read from the real files ---
expected="$T_TMP/expected"
: > "$expected"
for d in "$data_dir" "$jobs_dir" "$ingress_dir"; do
  flat="$T_TMP/flat.tsv"
  ys_flatten < "$d/compose.yaml" > "$flat"
  for svc in $(ys_children "$flat" services); do
    ref="$(ys_get "$flat" "services/$svc/image")"
    case "$ref" in *'$'*) ;; *) printf '%s\n' "$ref" >> "$expected" ;; esac
  done
done
tmpl_dir="$here/../../templates/go-react"
htmx_dir="$here/../../templates/go-htmx"
fapi_dir="$here/../../templates/fastapi-react"
flask_dir="$here/../../templates/flask"
node_dir="$here/../../templates/node-hono"
# A stage alias (FROM py-base AS deps) is never an image.
grep -h '^FROM ' "$jobs_dir/Dockerfile" "$tmpl_dir/Dockerfile" "$htmx_dir/Dockerfile" "$fapi_dir/Dockerfile" "$flask_dir/Dockerfile" "$node_dir/Dockerfile" | awk '$2 != "web" && $2 != "py-base" && $2 != "node-base" && $2 != "node-dev" && $2 != "deps" {print $2}' >> "$expected"
# The node-hono stage aliases are never images: no expected line is an alias name.
if grep -qxE 'node-base|deps|node-dev|build' "$expected"; then _fail "no node-hono stage alias is in the expected set" "got: $(cat "$expected")"; else _pass; fi
LC_ALL=C sort -u -o "$expected" "$expected"
# The template's node and sqlc images are in the set (its FROM web is a stage alias, never an image).
if grep -q '^node:' "$expected" && grep -q '^sqlc/sqlc:' "$expected"; then _pass; else _fail "the template's node and sqlc images are in the expected set" "got: $(cat "$expected")"; fi
if grep -q '^python:' "$expected" && grep -q '^ghcr.io/astral-sh/uv:' "$expected"; then _pass; else _fail "the python and uv images are in the expected set" "got: $(cat "$expected")"; fi
if [ "$(wc -l < "$expected")" -ge 5 ]; then _pass; else _fail "the expected image set was read" "got: $(cat "$expected")"; fi

# --- A scratch tree with the real prewarm.sh, run.sh and the files prewarm reads ---
S="$T_TMP/repo"
mkdir -p "$S/platform/test" "$S/platform/lib" "$S/platform/data" "$S/platform/jobs" "$S/platform/ingress" "$S/apps"
cp -- "$here/run.sh" "$here/prewarm.sh" "$S/platform/test/"
cp -- "$here/../lib/yaml-subset.sh" "$S/platform/lib/"
cp -- "$data_dir/compose.yaml" "$S/platform/data/"
cp -- "$ingress_dir/compose.yaml" "$S/platform/ingress/"
cp -- "$jobs_dir/compose.yaml" "$jobs_dir/Dockerfile" "$jobs_dir/go-env.sh" "$jobs_dir/GO_VERSION" "$S/platform/jobs/"
mkdir -p "$S/templates/go-react"
cp -- "$tmpl_dir/Dockerfile" "$S/templates/go-react/"
mkdir -p "$S/templates/go-htmx"
cp -- "$htmx_dir/Dockerfile" "$S/templates/go-htmx/"
mkdir -p "$S/templates/fastapi-react"
cp -- "$fapi_dir/Dockerfile" "$S/templates/fastapi-react/"
mkdir -p "$S/templates/flask"
cp -- "$flask_dir/Dockerfile" "$S/templates/flask/"
mkdir -p "$S/templates/node-hono"
cp -- "$node_dir/Dockerfile" "$S/templates/node-hono/"
R="$S/platform/test/run.sh"

PRESENT="$T_TMP/present"
: > "$PRESENT"
export PRESENT

# A docker stub: info and image inspect are configurable, pull always fails with an error text, every call is logged.
cat > "$STUB_BIN/docker" <<'EOF'
#!/usr/bin/env bash
# One write per call: prewarm pulls 3 at a time, and separate appends would interleave their pieces.
printf 'docker %s\n' "$*" >> "$CALL_LOG"
case "$1" in
  info) [ -z "${STUB_DOCKER_INFO_FAIL:-}" ] || { echo "Cannot connect to the Docker daemon" >&2; exit 1; } ;;
  image) grep -qxF -- "$3" "$PRESENT" ;;
  pull) echo "Error response from daemon: pull access denied for $2" >&2; exit 1 ;;
esac
EOF
# A go stub. By default it resolves a version no GO_VERSION file names, so go-env.sh returns 1; STUB_GO_VERSION makes it
# resolve that version instead. `go mod download` logs its directory and fails its first STUB_GO_MOD_FAILS calls (counted
# in GOMOD_COUNT) with the proxy error seen in CI.
GOMOD_COUNT="$T_TMP/gomod-count"
export GOMOD_COUNT
cat > "$STUB_BIN/go" <<'EOF'
#!/usr/bin/env bash
printf 'go %s\n' "$*" >> "$CALL_LOG"
case "$1" in
  version) echo "go version go${STUB_GO_VERSION:-0.0.1} linux/amd64" ;;
  mod)
    printf 'go mod download in %s\n' "$PWD" >> "$CALL_LOG"
    n="$(cat "$GOMOD_COUNT" 2> /dev/null || echo 0)"
    n=$((n + 1))
    echo "$n" > "$GOMOD_COUNT"
    if [ "$n" -le "${STUB_GO_MOD_FAILS:-0}" ]; then
      echo "read \"https://proxy.golang.org/x/@v/v1.zip\": stream error: stream ID 31; INTERNAL_ERROR; received from peer" >&2
      exit 1
    fi
    ;;
esac
EOF
chmod +x "$STUB_BIN/docker" "$STUB_BIN/go"

# fake <path> <class|-> <body...>: a fake test file; class - means unmarked.
fake() {
  local path="$S/$1" cls="$2"
  shift 2
  mkdir -p "$(dirname "$path")"
  {
    printf '#!/usr/bin/env bash\n'
    if [ "$cls" != "-" ]; then printf '# test-class: %s\n' "$cls"; fi
    printf '%s\n' "$@"
  } > "$path"
}
clear_tests() { rm -f "$S"/platform/*/test_*.sh "$S"/apps/*/test_*.sh; }

# pulled: the references the docker stub was asked to pull, sorted.
pulled() { grep '^docker pull ' "$CALL_LOG" | awk '{print $3}' | LC_ALL=C sort -u; }

# --- prewarm.sh itself: failing pulls and a failing go are logged, never fatal ---
first_ref="$(head -n 1 "$expected")"
printf '%s\n' "$first_ref" > "$PRESENT"
t_reset_calls
run_cmd "${ENVU[@]}" bash "$S/platform/test/prewarm.sh" images go
expect_rc "prewarm exits 0 although every pull and go-env fail" 0
expect_eq "the pulled set is the compose and Dockerfile set minus the present image" "$(pulled)" "$(grep -vxF -- "$first_ref" "$expected")"
expect_calls_lacks "a present image is not pulled" "docker pull $first_ref"
last_ref="$(tail -n 1 "$expected")"
expect_out_has "a failed pull is logged with its rc" "prewarm: $last_ref rc=1 "
expect_out_has "a failed pull is logged with the error text" "pull access denied for $last_ref"
expect_out_has "a failed go warm is logged with its rc" "prewarm: go rc=1 "
expect_out_has "a failed go warm is logged with the go-env error text" "go-env: go version mismatch"
expect_out_lacks "a runner image built locally is never pulled" 'RUNNER_TAG'

# Docker unreachable: nothing is pulled and the skip is logged.
t_reset_calls
run_cmd "${ENVU[@]}" env STUB_DOCKER_INFO_FAIL=1 bash "$S/platform/test/prewarm.sh" images
expect_rc "prewarm exits 0 when docker info fails" 0
expect_out_has "an unreachable docker is logged" "prewarm: images rc=0"
expect_out_has "the docker info error is logged" "Cannot connect to the Docker daemon"
expect_eq "no pull is attempted when docker info fails" "$(pulled)" ""

# Go only: no docker call at all.
t_reset_calls
run_cmd "${ENVU[@]}" bash "$S/platform/test/prewarm.sh" go
expect_rc "the go target alone exits 0" 0
expect_calls_lacks "the go target makes no docker call" "docker"

# --- Module downloads: only after the toolchain warms, retried per module, never fatal ---
go_version="$(tr -d '[:space:]' < "$jobs_dir/GO_VERSION")"
mkdir -p "$S/apps/demo" "$S/apps/other" "$S/apps/nomod"
printf 'module example.com/demo\n' > "$S/apps/demo/go.mod"
printf 'module example.com/other\n' > "$S/apps/other/go.mod"
mod_downloads() { grep -c '^go mod download in ' "$CALL_LOG"; }

# A failed toolchain warm skips the module downloads.
t_reset_calls
rm -f "$GOMOD_COUNT"
run_cmd "${ENVU[@]}" env PREWARM_GO_MODULES="apps/demo" bash "$S/platform/test/prewarm.sh" go
expect_rc "prewarm exits 0 when go-env fails with modules named" 0
expect_eq "no module is downloaded when the toolchain warm failed" "$(mod_downloads)" "0"

# Each named module is downloaded once in its own directory; a name with no go.mod is skipped and logged.
t_reset_calls
rm -f "$GOMOD_COUNT"
run_cmd "${ENVU[@]}" env STUB_GO_VERSION="$go_version" PREWARM_GO_MODULES="apps/demo apps/nomod apps/other" bash "$S/platform/test/prewarm.sh" go
expect_rc "prewarm exits 0 when every module downloads" 0
expect_out_has "the toolchain warm succeeded" "prewarm: go rc=0 "
expect_calls_has "the first module is downloaded in its directory" "go mod download in $S/apps/demo"
expect_calls_has "the second module is downloaded in its directory" "go mod download in $S/apps/other"
expect_eq "each module is downloaded exactly once" "$(mod_downloads)" "2"
expect_out_has "a successful download is logged" "prewarm: go-mod apps/demo attempt 1/3 rc=0 "
expect_out_has "a name with no go.mod is skipped and logged" "prewarm: go-mod apps/nomod rc=0 0.0s skipped, no go.mod"

# Two proxy errors, then success: retried, every attempt logged with its error text.
t_reset_calls
rm -f "$GOMOD_COUNT"
run_cmd "${ENVU[@]}" env STUB_GO_VERSION="$go_version" STUB_GO_MOD_FAILS=2 PREWARM_GO_RETRY_SLEEP=0 PREWARM_GO_MODULES="apps/demo" bash "$S/platform/test/prewarm.sh" go
expect_rc "prewarm exits 0 after a retried download" 0
expect_eq "a download that fails twice is tried three times" "$(mod_downloads)" "3"
expect_out_has "the first failed attempt is logged with its rc" "prewarm: go-mod apps/demo attempt 1/3 rc=1 "
expect_out_has "a failed attempt is logged with the proxy error" "INTERNAL_ERROR; received from peer"
expect_out_has "the final attempt is logged as a success" "prewarm: go-mod apps/demo attempt 3/3 rc=0 "

# A download that never succeeds stops at the attempt cap and still exits 0.
t_reset_calls
rm -f "$GOMOD_COUNT"
run_cmd "${ENVU[@]}" env STUB_GO_VERSION="$go_version" STUB_GO_MOD_FAILS=99 PREWARM_GO_RETRY_SLEEP=0 PREWARM_GO_ATTEMPTS=2 PREWARM_GO_MODULES="apps/demo" bash "$S/platform/test/prewarm.sh" go
expect_rc "prewarm exits 0 when every download attempt fails" 0
expect_eq "PREWARM_GO_ATTEMPTS caps the tries" "$(mod_downloads)" "2"
expect_out_has "the last failed attempt is logged" "prewarm: go-mod apps/demo attempt 2/2 rc=1 "

# An unknown target is ignored, still rc 0.
run_cmd "${ENVU[@]}" bash "$S/platform/test/prewarm.sh" bogus
expect_rc "an unknown target exits 0" 0

# Dockerfile FROM forms: a --platform flag is skipped, an alias is remembered, a later FROM of that alias and scratch are not images.
printf '%s\n' 'FROM --platform=linux/amd64 fixture-base:1 AS build' 'RUN true' 'FROM build' 'FROM scratch' > "$S/platform/jobs/Dockerfile"
t_reset_calls
run_cmd "${ENVU[@]}" bash "$S/platform/test/prewarm.sh" images
expect_rc "prewarm exits 0 with the alias fixture Dockerfile" 0
expect_calls_has "the real image of a flagged, aliased FROM is pulled" "docker pull fixture-base:1"
expect_eq "the image is pulled exactly once" "$(pulled | grep -cxF 'fixture-base:1')" "1"
expect_calls_lacks "a FROM of an earlier alias is not pulled" "docker pull build"
expect_calls_lacks "FROM scratch is not pulled" "docker pull scratch"
expect_calls_lacks "the --platform flag is not taken as the image" "docker pull --platform"
cp -- "$jobs_dir/Dockerfile" "$S/platform/jobs/"

# --- run.sh with the real prewarm.sh: failures never stop the run ---
clear_tests
fake platform/test/test_dock.sh docker 'echo dock-ran' 'exit 0'
fake platform/test/test_mock.sh - 'echo mock-ran' 'exit 0'
t_reset_calls
run_cmd "${ENVU[@]}" bash "$R" platform/test/test_dock.sh platform/test/test_mock.sh
expect_rc "run.sh passes although prewarm failed on every item" 0
expect_out_has "the docker file still ran" "== platform/test/test_dock.sh ok "
expect_out_has "the mocked file still ran" "== platform/test/test_mock.sh ok "
expect_out_has "the prewarm failure is in the run output" "prewarm: go rc=1 "
expect_out_has "the summary has a prewarm line" "-- prewarm "
expect_eq "run.sh pulled exactly the expected set" "$(pulled)" "$(grep -vxF -- "$first_ref" "$expected")"

# --- run.sh target selection, with a prewarm.sh that only records its arguments ---
printf '#!/usr/bin/env bash\necho "prewarm $*" >> "$CALL_LOG"\necho "mods ${PREWARM_GO_MODULES-unset}" >> "$CALL_LOG"\n' > "$S/platform/test/prewarm.sh"

prewarm_calls() { grep '^prewarm ' "$CALL_LOG" | paste -sd'|' -; }
prewarm_mods() { sed -n 's/^mods //p' "$CALL_LOG" | paste -sd'|' -; }

# The modules passed: the nearest go.mod above each selected file, deduplicated, none for a file under no module.
clear_tests
fake apps/demo/test_x.sh heavy 'exit 0'
fake apps/demo/test_y.sh heavy 'exit 0'
fake apps/other/test_z.sh heavy 'exit 0'
fake platform/test/test_h.sh heavy 'exit 0'
t_reset_calls
run_cmd "${ENVU[@]}" bash "$R" apps/demo/test_x.sh apps/demo/test_y.sh platform/test/test_h.sh apps/other/test_z.sh
expect_rc "a run over files in two modules passes" 0
expect_eq "each selected file's module is passed once, in selection order" "$(prewarm_mods)" "apps/demo apps/other"
t_reset_calls
run_cmd "${ENVU[@]}" bash "$R" platform/test/test_h.sh
expect_eq "a file under no go.mod passes no module" "$(prewarm_mods)" ""
clear_tests
fake apps/demo/sub/deep/test_n.sh heavy 'exit 0'
t_reset_calls
run_cmd "${ENVU[@]}" bash "$R" apps/demo/sub/deep/test_n.sh
expect_eq "a nested file walks up to the nearest go.mod" "$(prewarm_mods)" "apps/demo"
clear_tests
fake apps/demo/test_x.sh heavy 'exit 0'
fake apps/demo/test_y.sh heavy 'exit 0'
t_reset_calls
run_cmd "${ENVU[@]}" bash "$R" apps/demo/test_x.sh ./apps/demo/test_y.sh "$S/apps/demo/test_x.sh"
expect_eq "./ and absolute paths dedupe to the root-relative module" "$(prewarm_mods)" "apps/demo"
# A mocked file with no Go use under a module: go is not a target, so no module is passed.
clear_tests
fake apps/demo/test_m.sh - 'exit 0'
t_reset_calls
run_cmd "${ENVU[@]}" bash "$R" apps/demo/test_m.sh
expect_eq "a selection with no Go target passes no module" "$(prewarm_mods)" ""
rm -rf "$S/apps/demo" "$S/apps/other" "$S/apps/nomod"

clear_tests
fake platform/test/test_a.sh - 'exit 0'
fake platform/test/test_b.sh - 'echo "no go here"' 'exit 0'
t_reset_calls
run_cmd "${ENVU[@]}" bash "$R"
expect_rc "a mocked-only selection runs" 0
expect_eq "a mocked-only selection with no Go use makes no prewarm call" "$(prewarm_calls)" ""
expect_out_lacks "no prewarm summary line without a call" "-- prewarm "

clear_tests
fake platform/test/test_a.sh - 'exit 0'
fake platform/test/test_g.sh - '# uses platform/jobs/go-env.sh' 'exit 0'
t_reset_calls
run_cmd "${ENVU[@]}" bash "$R"
expect_eq "a mocked file that sources go-env.sh triggers only go" "$(prewarm_calls)" "prewarm go"
expect_out_has "the prewarm summary line names the target" "-- prewarm "

clear_tests
fake platform/test/test_c.sh - '# runs platform/lint/check-go.sh' 'exit 0'
t_reset_calls
run_cmd "${ENVU[@]}" bash "$R"
expect_eq "a mocked file that runs check-go.sh triggers only go" "$(prewarm_calls)" "prewarm go"

clear_tests
fake platform/test/test_h.sh heavy 'exit 0'
t_reset_calls
run_cmd "${ENVU[@]}" bash "$R"
expect_eq "a heavy file triggers go, never images" "$(prewarm_calls)" "prewarm go"

clear_tests
fake platform/test/test_d.sh docker 'exit 0'
fake platform/test/test_a.sh - 'exit 0'
t_reset_calls
run_cmd "${ENVU[@]}" bash "$R"
expect_eq "a docker file triggers images and go" "$(prewarm_calls)" "prewarm images go"

t_reset_calls
run_cmd "${ENVU[@]}" env PLATFORM_TEST_RUNNER=1 bash "$R"
expect_eq "a nested runner makes no prewarm call" "$(prewarm_calls)" ""

rm -f "$S/platform/test/prewarm.sh"
t_reset_calls
run_cmd "${ENVU[@]}" bash "$R"
expect_rc "a tree with no prewarm.sh still runs" 0
expect_out_has "the docker file runs without prewarm.sh" "== platform/test/test_d.sh ok "
expect_eq "a tree with no prewarm.sh makes no call" "$(prewarm_calls)" ""

t_finish
