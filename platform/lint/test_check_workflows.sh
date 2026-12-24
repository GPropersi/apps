#!/usr/bin/env bash
# Tests for check-workflows.sh against scratch git repos: action pinning, pull_request_target, and the main-only guard
# on environment jobs.
# SC2016: the gate-mutation sed scripts are literal text; their $ are sed anchors or workflow text, not shell expansions.
# shellcheck disable=SC2016
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
check="$here/check-workflows.sh"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

sha="$(printf 'a%.0s' $(seq 40))"
passed=0
failed=0

# new_root: an empty git repo in $root.
new_root() {
  root="$(mktemp -d "$tmp/root-XXXXXX")"
  mkdir -p "$root/.github/workflows"
  git -C "$root" init -q
}

# add_wf <file name> <text>  (text is printf %b)
add_wf() {
  printf '%b' "$2" > "$root/.github/workflows/$1"
  git -C "$root" add -A
}

run_check() {
  rc=0
  out="$("$check" --root "$root" 2>&1)" || rc=$?
}

expect_pass() {
  if [ "$rc" -eq 0 ]; then passed=$((passed + 1)); else failed=$((failed + 1)); echo "FAIL: $1 (rc=$rc)"; echo "$out"; fi
}

# expect_fail <label> <regex the output must match>
expect_fail() {
  if [ "$rc" -eq 1 ] && grep -qE -- "$2" <<< "$out"; then
    passed=$((passed + 1))
  else
    failed=$((failed + 1)); echo "FAIL: $1 (rc=$rc, wanted /$2/)"; echo "$out"
  fi
}

# expect_only <label> <regex>: like expect_fail, and the output holds exactly one ci.yml reason line (no dependent or
# unrelated reason fires beside it).
expect_only() {
  local n
  n="$(grep -c '^\.github/workflows/ci\.yml: ' <<< "$out" || true)"
  if [ "$rc" -eq 1 ] && grep -qE -- "$2" <<< "$out" && [ "$n" -eq 1 ]; then
    passed=$((passed + 1))
  else
    failed=$((failed + 1)); echo "FAIL: $1 (rc=$rc, wanted exactly one ci.yml reason matching /$2/, found $n)"; echo "$out"
  fi
}

head_txt="name: t\non:\n  push:\n    branches: [main]\npermissions:\n  contents: read\n"
dispatch_head="name: t\non:\n  workflow_dispatch:\npermissions:\n  contents: read\n"

new_root; run_check
expect_pass "no workflows passes"

new_root; add_wf a.yml "${head_txt}jobs:\n  ci:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@$sha # v7\n      - uses: ./.github/actions/local\n"; run_check
expect_pass "pinned and local uses"

new_root; add_wf a.yml "${head_txt}jobs:\n  ci:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n"; run_check
expect_fail "floating tag" "^\\.github/workflows/a\\.yml: uses actions/checkout@v4 is not pinned"

new_root; add_wf a.yml "${head_txt}jobs:\n  ci:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@abc123\n"; run_check
expect_fail "short sha" "is not pinned to a 40-hex"

new_root; add_wf a.yml "${head_txt}jobs:\n  call:\n    uses: org/repo/.github/workflows/x.yml@main\n"; run_check
expect_fail "floating reusable workflow" "x\\.yml@main is not pinned"

new_root; add_wf a.yml "name: t\non:\n  pull_request_target:\njobs:\n  ci:\n    runs-on: ubuntu-latest\n    steps:\n      - run: true\n"; run_check
expect_fail "pull_request_target" "pull_request_target is forbidden"

new_root; add_wf a.yml "# never use pull_request_target here\n${head_txt}jobs:\n  ci:\n    runs-on: ubuntu-latest\n    steps:\n      - run: true\n"; run_check
expect_pass "pull_request_target in a comment"

new_root; add_wf a.yml "${head_txt}jobs:\n  d:\n    runs-on: ubuntu-latest\n    environment: production\n    steps:\n      - run: true\n"; run_check
expect_fail "environment job with no guard" "job d has environment: but no if:"

new_root; add_wf a.yml "${head_txt}jobs:\n  d:\n    if: github.event_name == 'pull_request' || github.ref == 'refs/heads/main'\n    runs-on: ubuntu-latest\n    environment: production\n    steps:\n      - run: true\n"; run_check
expect_fail "guard that allows pull_request" "job d has environment: but no if:"

new_root; add_wf a.yml "${head_txt}jobs:\n  d:\n    if: github.event_name == 'push'\n    runs-on: ubuntu-latest\n    environment: production\n    steps:\n      - run: true\n"; run_check
expect_fail "guard without the main ref" "job d has environment: but no if:"

new_root; add_wf app-rollback.yml "${dispatch_head}jobs:\n  d:\n    if: github.ref == 'refs/heads/main'\n    runs-on: ubuntu-latest\n    environment: production\n    concurrency:\n      group: deploy-x\n      cancel-in-progress: false\n      queue: max\n    steps:\n      - run: true\n"; run_check
expect_pass "main ref guard (push and workflow_dispatch)"

new_root; add_wf app-rollback.yml "${dispatch_head}jobs:\n  d:\n    if: github.ref == 'refs/heads/main'\n    runs-on: ubuntu-latest\n    environment: production\n    concurrency:\n      group: deploy-x\n      cancel-in-progress: false\n      queue: max\n    steps:\n      - run: true\n"; run_check
expect_pass "workflow_dispatch job with a main ref guard"

new_root; add_wf a.yaml "${head_txt}jobs:\n  d:\n    runs-on: ubuntu-latest\n    environment: production\n    steps:\n      - run: true\n"; run_check
expect_fail ".yaml extension is checked" "job d has environment:"

for g in "github.ref == 'refs/heads/main' || true" "github.ref == 'refs/heads/main' || github.event_name == 'workflow_run'" "github.ref == 'refs/heads/main-evil'" "!(github.ref == 'refs/heads/main')" "false # github.ref == 'refs/heads/main'"; do
  new_root; add_wf a.yml "${head_txt}jobs:\n  d:\n    if: $g\n    runs-on: ubuntu-latest\n    environment: production\n    steps:\n      - run: true\n"; run_check
  expect_fail "weak guard: $g" "job d has environment:"
done

new_root; add_wf a.yml "name: t\non: push\njobs:\n    d:\n        runs-on: ubuntu-latest\n        environment: production\n"; run_check
expect_fail "4-space indented jobs are refused, not skipped" "no job at 2-space indent"

new_root; add_wf a.yml "name: t\non: push\njobs: {d: {environment: production}}\n"; run_check
expect_fail "inline jobs mapping" "must be a block mapping"

new_root; add_wf app-rollback.yml "${dispatch_head}jobs:\n  d:\n    if: github.ref == 'refs/heads/main'\r\n    runs-on: ubuntu-latest\n    environment: production\n    concurrency:\n      group: deploy-x\n      cancel-in-progress: false\n      queue: max\n    steps:\n      - uses: actions/checkout@$sha  \r\n"; run_check
expect_pass "CRLF and trailing whitespace"

new_root; add_wf app-rollback.yml "${dispatch_head}jobs:\n  d:\n    if: >-\n      github.actor == 'x' &&\n      github.ref == 'refs/heads/main'\n    runs-on: ubuntu-latest\n    environment:\n      name: production\n    concurrency:\n      group: deploy-x\n      cancel-in-progress: false\n      queue: max\n    steps:\n      - run: true\n"; run_check
expect_pass "multi-line guard with a mapping environment"

new_root; add_wf a.yml "${head_txt}jobs:\n  ok:\n    if: github.ref == 'refs/heads/main'\n    runs-on: ubuntu-latest\n    environment: production\n    steps:\n      - run: true\n  bad:\n    runs-on: ubuntu-latest\n    environment: production\n    steps:\n      - run: true\n"; run_check
expect_fail "second job unguarded" "job bad has environment:"

new_root; add_wf a.yml "${head_txt}jobs:\n  plain:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo environment: x\n"; run_check
expect_pass "job without environment needs no guard"

# --- run: block expressions -------------------------------------------------------------------------------------------
new_root; add_wf a.yml "${head_txt}jobs:\n  j:\n    runs-on: ubuntu-latest\n    steps:\n      - run: ssh \${{ secrets.GITHUB_TOKEN }}\n"; run_check
expect_fail "token expression in a one-line run" "interpolates a token expression"

new_root; add_wf a.yml "${head_txt}jobs:\n  j:\n    runs-on: ubuntu-latest\n    steps:\n      - name: x\n        run: |\n          echo hi\n          echo \${{ github.token }}\n"; run_check
expect_fail "token expression in a multi-line run" "interpolates a token expression"

new_root; add_wf a.yml "${head_txt}jobs:\n  j:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo \${{ env.PULL_TOKEN }}\n"; run_check
expect_fail "token env expression in a run" "interpolates a token expression"

for e in "inputs.app" "matrix.app" "needs.resolve.outputs.apps"; do
  new_root; add_wf a.yml "${head_txt}jobs:\n  j:\n    runs-on: ubuntu-latest\n    steps:\n      - run: |\n          make test-app APP=\${{ $e }}\n"; run_check
  expect_fail "expression in a run: $e" "interpolates an inputs, matrix or needs output"
done

new_root; add_wf a.yml "${head_txt}jobs:\n  j:\n    runs-on: ubuntu-latest\n    steps:\n      - name: x\n        env:\n          APP: \${{ inputs.app }}\n          T: \${{ secrets.GITHUB_TOKEN }}\n        run: |\n          printf '%%s' \"\$T\" | make test-app APP=\"\$APP\"\n      - run: echo done\n"; run_check
expect_pass "the same values through env:"

for e in "github.head_ref" "github.event.pull_request.title" "github.ref_name" "steps.x.outputs.y" "github.sha" "vars.HOST" "secrets.TS_OAUTH_SECRET"; do
  new_root; add_wf a.yml "${head_txt}jobs:\n  j:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo \${{ $e }}\n"; run_check
  expect_fail "any expression in a one-line run: $e" "holds a [$][{][{] [}][}] expression"
done

# --- deploy host mask -------------------------------------------------------------------------------------------------
new_root; add_wf a.yml "${head_txt}jobs:\n  j:\n    runs-on: ubuntu-latest\n    steps:\n      - env:\n          H: \${{ vars.PLATFORM_DEPLOY_HOST }}\n        run: ssh \"\$H\" x\n"; run_check
expect_fail "deploy host used without a mask" "never masks it"
new_root; add_wf a.yml "${head_txt}jobs:\n  j:\n    runs-on: ubuntu-latest\n    steps:\n      - env:\n          H: \${{ vars.PLATFORM_DEPLOY_HOST }}\n        run: |\n          echo \"::add-mask::\$H\"\n          ssh \"\$H\" x\n"; run_check
expect_pass "deploy host used with a mask"

# --- triggers ---------------------------------------------------------------------------------------------------------
for tr in workflow_run issue_comment pull_request_review repository_dispatch; do
  new_root; add_wf a.yml "name: t\non:\n  $tr:\n    types: [completed]\npermissions:\n  contents: read\njobs:\n  j:\n    runs-on: ubuntu-latest\n    steps:\n      - run: true\n"; run_check
  expect_fail "forbidden trigger $tr" "trigger $tr is forbidden"
done
new_root; add_wf a.yml "name: t\non: [push, workflow_run]\npermissions:\n  contents: read\njobs:\n  j:\n    runs-on: ubuntu-latest\n    steps:\n      - run: true\n"; run_check
expect_fail "forbidden trigger in the inline form" "trigger workflow_run is forbidden"
new_root; add_wf app-rollback.yml "name: t\non:\n  workflow_dispatch:\n  push:\npermissions:\n  contents: read\njobs:\n  j:\n    runs-on: ubuntu-latest\n    steps:\n      - run: true\n"; run_check
expect_fail "a chain file with an extra trigger" "trigger push is not in the allow-list for app-rollback.yml"
new_root; add_wf app-rollback.yml "name: t\non:\n  workflow_dispatch:\npermissions:\n  contents: read\njobs:\n  j:\n    runs-on: ubuntu-latest\n    steps:\n      - run: true\n"; run_check
expect_pass "a chain file with its exact trigger"

# --- permissions ------------------------------------------------------------------------------------------------------
new_root; add_wf a.yml "name: t\non: push\njobs:\n  j:\n    runs-on: ubuntu-latest\n    steps:\n      - run: true\n"; run_check
expect_fail "a job with no permissions anywhere" "job j has no permissions"

new_root; add_wf a.yml "name: t\non: push\njobs:\n  j:\n    permissions:\n      contents: read\n    runs-on: ubuntu-latest\n    steps:\n      - run: true\n"; run_check
expect_pass "job-level permissions without a workflow block"

new_root; add_wf b.yml "${head_txt}jobs:\n  j:\n    runs-on: ubuntu-latest\n    steps:\n      - run: true\n"; add_wf a.yml "${head_txt}jobs:\n  c:\n    uses: ./.github/workflows/b.yml\n"; run_check
expect_fail "a calling job without job-level permissions" "job c calls a reusable workflow and must set permissions on the job"

# --- secrets in a workflow with a pull_request trigger ----------------------------------------------------------------
pr_head="name: t\non:\n  pull_request:\n  push:\n    branches: [main]\npermissions:\n  contents: read\n"
new_root; add_wf a.yml "${pr_head}jobs:\n  j:\n    runs-on: ubuntu-latest\n    steps:\n      - run: true\n        env:\n          X: \${{ secrets.DEPLOY_KEY }}\n"; run_check
expect_fail "an unguarded secret job in a pull_request workflow" "job j reaches a secret or environment in a workflow with a pull_request trigger"

new_root; add_wf a.yml "${pr_head}jobs:\n  j:\n    runs-on: ubuntu-latest\n    steps:\n      - run: true\n        env:\n          X: \${{ secrets.GITHUB_TOKEN }}\n"; run_check
expect_pass "secrets.GITHUB_TOKEN alone needs no guard"

new_root; add_wf a.yml "${pr_head}jobs:\n  j:\n    if: github.ref == 'refs/heads/main'\n    runs-on: ubuntu-latest\n    steps:\n      - run: true\n        env:\n          X: \${{ secrets.DEPLOY_KEY }}\n"; run_check
expect_pass "a guarded secret job in a pull_request workflow"

for s in "secrets['FOO']" 'secrets["FOO"]' "toJSON(secrets)"; do
  new_root; add_wf a.yml "${pr_head}jobs:\n  j:\n    runs-on: ubuntu-latest\n    steps:\n      - run: true\n        env:\n          X: \${{ $s }}\n"; run_check
  expect_fail "unguarded secret in the form $s" "job j reaches a secret or environment in a workflow with a pull_request trigger"
done

new_root; add_wf a.yml "${pr_head}jobs:\n  j:\n    runs-on: ubuntu-latest\n    steps:\n      - run: true\n        env:\n          X: \${{ secrets['GITHUB_TOKEN'] }}\n"; run_check
expect_pass "secrets['GITHUB_TOKEN'] alone needs no guard"

new_root; add_wf a.yml "${head_txt}jobs:\n  \"j\":\n    runs-on: ubuntu-latest\n    steps:\n      - run: true\n"; run_check
expect_fail "a quoted job id is refused, not misattributed" "is not a plain name"

new_root; add_wf a.yml "${head_txt}jobs:\n  c:\n    permissions:\n      contents: read\n    uses: ./.github/workflows/missing.yml\n"; run_check
expect_fail "a call to a workflow that is not tracked" "calls missing.yml, which is not a tracked workflow"

# --- the deploy chain, from the real workflow files -------------------------------------------------------------------
real_wf="$(cd "$here/../.." && pwd)/.github/workflows"

# real_root: a scratch repo holding copies of the real chain workflows.
real_root() {
  new_root
  cp "$real_wf/ci.yml" "$real_wf/app-deploy.yml" "$real_wf/app-deploy-one.yml" "$real_wf/app-rollback.yml" "$real_wf/notifs-exchange.yml" "$root/.github/workflows/"
  git -C "$root" add -A
}

# mut <file> <sed -E expression>: edit a copied workflow; a mutation that changes nothing is a test bug.
mut() {
  local f="$root/.github/workflows/$1"
  cp "$f" "$tmp/before.yml"
  sed -i -E "$2" "$f"
  if cmp -s "$f" "$tmp/before.yml"; then failed=$((failed + 1)); echo "FAIL: mutation changed nothing: $1 $2"; fi
  git -C "$root" add -A
}

real_root; run_check
expect_pass "the real chain passes"

real_root; mut app-deploy.yml "s#if: github.ref == 'refs/heads/main' && needs#if: github.event_name == 'push' \\&\\& github.ref == 'refs/heads/main' \\&\\& needs#"; run_check
expect_fail "fan-out requiring event_name == push" "job fan-out must not require github.event_name == 'push'"

real_root; mut app-deploy.yml "s#if: github.ref == 'refs/heads/main' && needs.*#if: github.event_name == 'push'#"; run_check
expect_fail "fan-out guarded by event_name == push alone" "job fan-out .*needs the main guard"

real_root; mut app-deploy.yml "/^    if: github.ref == 'refs\\/heads\\/main'/d"; run_check
expect_fail "fan-out with no guard" "job fan-out .*needs the main guard"

real_root; mut ci.yml "s#if: github.event_name == 'push' && github.ref == 'refs/heads/main' && needs#if: github.ref == 'refs/heads/main' \\&\\& needs#"; run_check
expect_fail "caller without the push guard" "job app-deploy calls app-deploy.yml without the push\\+main if:"

real_root; mut ci.yml "/^    if: .*needs\\.detect\\.outputs/d"; run_check
expect_fail "unguarded caller of app-deploy.yml" "job app-deploy calls app-deploy.yml without the push\\+main if:"
expect_fail "unguarded caller in a pull_request workflow" "job app-deploy reaches a secret or environment in a workflow with a pull_request trigger"

real_root; mut app-deploy.yml "s#fail-fast: false#fail-fast: true#"; run_check
expect_fail "fail-fast true on the fan-out" "job fan-out calls app-deploy-one.yml and must set strategy fail-fast: false"

real_root; mut app-deploy.yml "s#^        app: .*#        other: x#"; run_check
expect_fail "a matrix without an app axis" "job fan-out calls app-deploy-one.yml and must set strategy fail-fast: false and a matrix"

real_root; mut app-deploy-one.yml "s#needs: \\[test, build\\]#needs: [build]#"; run_check
expect_fail "deploy not needing test" "job deploy must need test and build"

real_root; mut app-deploy-one.yml "s#needs: \\[arch, test\\]#needs: [arch]#"; run_check
expect_fail "build not needing test" "job build must need arch and test"

real_root; mut app-deploy-one.yml "s#packages: read#packages: write#"; run_check
expect_fail "deploy declaring packages: write" "job deploy must declare packages: read"

real_root; printf '  extra:\n    if: github.ref == '"'"'refs/heads/main'"'"'\n    runs-on: ubuntu-latest\n    environment: production\n    steps:\n      - run: true\n' >> "$root/.github/workflows/ci.yml"; git -C "$root" add -A; run_check
expect_fail "environment outside the deploy workflows" "job extra has environment:, which is allowed only in app-deploy-one.yml, app-rollback.yml and notifs-exchange.yml"

# --- notifs-exchange.yml: the one standalone workflow that may hold an environment, dispatch-only ------------------------
mini_exchange="name: t\non:\n  workflow_dispatch:\npermissions: {}\njobs:\n  d:\n    if: github.ref == 'refs/heads/main'\n    runs-on: ubuntu-latest\n    environment: production\n    permissions:\n      contents: read\n      id-token: write\n    steps:\n      - run: true\n"
new_root; add_wf notifs-exchange.yml "$mini_exchange"; run_check
expect_pass "notifs-exchange.yml: dispatch-only environment job with the main guard"

new_root; add_wf other.yml "$mini_exchange"; run_check
expect_fail "the relaxation does not extend to another file name" "job d has environment:, which is allowed only in app-deploy-one.yml, app-rollback.yml and notifs-exchange.yml"

new_root; add_wf notifs-exchange.yml "name: t\non:\n  workflow_dispatch:\npermissions: {}\njobs:\n  d:\n    runs-on: ubuntu-latest\n    environment: production\n    permissions:\n      contents: read\n    steps:\n      - run: true\n"; run_check
expect_fail "notifs-exchange.yml environment job without the main guard" "job d has environment: but no if:"

new_root; add_wf notifs-exchange.yml "name: t\non:\n  workflow_dispatch:\n  push:\npermissions: {}\njobs:\n  d:\n    runs-on: ubuntu-latest\n    permissions:\n      contents: read\n    steps:\n      - run: true\n"; run_check
expect_fail "notifs-exchange.yml with a push trigger" "trigger push is not in the allow-list for notifs-exchange.yml"

new_root; add_wf notifs-exchange.yml "name: t\non:\n  workflow_dispatch:\n  workflow_run:\n    workflows: [x]\n    types: [completed]\npermissions: {}\njobs:\n  d:\n    runs-on: ubuntu-latest\n    permissions:\n      contents: read\n    steps:\n      - run: true\n"; run_check
expect_fail "notifs-exchange.yml with a workflow_run trigger" "trigger workflow_run is forbidden"

new_root; add_wf other.yml "name: t\non:\n  workflow_dispatch:\npermissions: {}\njobs:\n  d:\n    runs-on: ubuntu-latest\n    permissions:\n      contents: read\n    steps:\n      - run: true\n"; run_check
expect_pass "a plain dispatch-only workflow under another name is still fine"

real_root; mut notifs-exchange.yml "s#^  workflow_dispatch:#  workflow_dispatch:\n  push:#"; run_check
expect_fail "the real notifs-exchange.yml with a push trigger added" "trigger push is not in the allow-list for notifs-exchange.yml"

real_root; mut notifs-exchange.yml "/^    if: github.ref == 'refs\\/heads\\/main' && needs/d"; run_check
expect_fail "the real notifs-exchange.yml exchange job without the main guard" "job exchange has environment: but no if:"

real_root; mut notifs-exchange.yml "s#run: platform/ci/notifs-key-install.sh \"[\$]APP\"#run: platform/ci/notifs-key-install.sh \${{ matrix.app }}#"; run_check
expect_fail "the real notifs-exchange.yml interpolating the app into a run" "interpolates an inputs, matrix or needs output"

real_root; mut notifs-exchange.yml "s#actions/checkout@[0-9a-f]{40}#actions/checkout@v7#"; run_check
expect_fail "the real notifs-exchange.yml with an unpinned action" "is not pinned to a 40-hex"

# The key is masked before any step that could echo it: the mask step precedes the install step, and no step between the
# exchange and the mask touches the key.
xw="$real_wf/notifs-exchange.yml"

# mask_check <file>: exchange (id: notifs) < mask < install; the key is first read by the mask step itself (within 3 lines
# before its add-mask line), and the mask step has no if: in the 4 lines before it. Returns 0 when all hold.
# SC2016: the patterns are literal text, not shell expansions.
# shellcheck disable=SC2016
mask_check() {
  local f="$1" exchange_line mask_line install_line first_key
  exchange_line="$(grep -n '^        id: notifs$' "$f" | head -n 1 | cut -d: -f1)"
  mask_line="$(grep -n '::add-mask::\$NOTIFS_KEY' "$f" | head -n 1 | cut -d: -f1)"
  install_line="$(grep -n 'platform/ci/notifs-key-install.sh' "$f" | head -n 1 | cut -d: -f1)"
  first_key="$(grep -n 'steps.notifs.outputs.key' "$f" | head -n 1 | cut -d: -f1)"
  if [ -z "$exchange_line" ] || [ -z "$mask_line" ] || [ -z "$install_line" ] || [ -z "$first_key" ]; then return 1; fi
  if ! { [ "$exchange_line" -lt "$mask_line" ] && [ "$mask_line" -lt "$install_line" ]; }; then return 1; fi
  if [ "$first_key" -le "$exchange_line" ] || [ $((mask_line - first_key)) -lt 0 ] || [ $((mask_line - first_key)) -gt 3 ]; then return 1; fi
  if sed -n "$((mask_line - 4)),$((mask_line - 1))p" "$f" | grep -qE '^ *(- )?if:'; then return 1; fi
  return 0
}

# dryrun_check <file>: the dry-run input reaches the install step as DRY_RUN, and the tailnet join (the only path to the
# host) is skipped for it. Returns 0 when both hold.
# shellcheck disable=SC2016
dryrun_check() {
  local f="$1"
  grep -qF 'DRY_RUN: ${{ inputs.dry-run }}' "$f" || return 1
  grep -A1 '^      - name: Join the tailnet$' "$f" | grep -qF '        if: inputs.dry-run == false' || return 1
  return 0
}

if mask_check "$xw"; then passed=$((passed + 1)); else failed=$((failed + 1)); echo "FAIL: the key is not add-masked before the install step"; fi
if dryrun_check "$xw"; then passed=$((passed + 1)); else failed=$((failed + 1)); echo "FAIL: notifs-exchange.yml wires dry-run into DRY_RUN and skips the tailnet join for it"; fi

# check_must_fail <name> <check function>: the check must reject the mutated copy.
check_must_fail() {
  if "$2" "$root/.github/workflows/notifs-exchange.yml"; then
    failed=$((failed + 1)); echo "FAIL: $1 (the check still passed)"
  else
    passed=$((passed + 1))
  fi
}

real_root; mut notifs-exchange.yml "s#if: inputs.dry-run == false#if: true#"
check_must_fail "the tailnet join no longer skipped for a dry run is caught" dryrun_check

real_root; mut notifs-exchange.yml "s#DRY_RUN: [$][{][{] inputs.dry-run [}][}]#DRY_RUN: false#"
check_must_fail "a hardcoded DRY_RUN is caught" dryrun_check

real_root; mut notifs-exchange.yml "/::add-mask::[$]NOTIFS_KEY/d"
check_must_fail "a deleted mask step line is caught" mask_check

real_root; mut notifs-exchange.yml "s#^(      - name: Mask the key)\$#\1\n        if: always()#"
check_must_fail "a conditional mask step is caught" mask_check

real_root; printf '  again:\n    permissions:\n      contents: read\n      packages: write\n    uses: ./.github/workflows/app-deploy.yml\n    with:\n      apps: x\n' >> "$root/.github/workflows/app-deploy-one.yml"; git -C "$root" add -A; run_check
expect_fail "nesting past three levels" "workflow nests [0-9]+ levels deep"

real_root; mut ci.yml "s#packages: write#packages: read#"; run_check
expect_fail "caller grants below what the chain needs" "job app-deploy grants packages below what the workflow it calls"

real_root; mut app-deploy.yml "s#packages: write#packages: read#"; run_check
expect_fail "fan-out grants below what the build needs" "job fan-out grants packages below what the workflow it calls \\(app-deploy-one.yml\\)"

real_root; mut app-deploy-one.yml "s#cancel-in-progress: false#cancel-in-progress: true#"; run_check
expect_fail "deploy cancelling in progress" "job deploy needs a deploy-<app> concurrency group with queue: max and cancel-in-progress: false"

real_root; mut app-rollback.yml "/queue: max/d"; run_check
expect_fail "rollback without queue: max" "job rollback needs a deploy-<app> concurrency group"

real_root; mut app-rollback.yml "s#group: deploy-#group: other-#"; run_check
expect_fail "rollback in a different group" "job rollback needs a deploy-<app> concurrency group"

real_root; mut app-deploy-one.yml "s#^    if: github.ref == 'refs/heads/main'#    if: github.event_name == 'push'#"; run_check
expect_fail "deploy without the main guard" "job deploy has environment: but no if:"

real_root; mut app-deploy-one.yml "s#run: make test-app APP=\"[\$]APP\"#run: make test-app APP=\${{ inputs.app }}#"; run_check
expect_fail "the real test step interpolating the app" "interpolates an inputs, matrix or needs output"

# Rule 14: the host installer gate in app-deploy-one.yml. The real file passes (the real chain case above); each violation
# fails, and a commented `# || true` in the gate run: is ignored.
gate_range='/^      - name: Check host installers$/,/check-installer-stamps\.sh/'
gate_pat="the host installer gate"

real_root; mut app-deploy-one.yml "${gate_range}d"; run_check
expect_fail "gate step missing" "has no step whose run: calls check-installer-stamps\\.sh"

real_root; mut app-deploy-one.yml "${gate_range}{H;d};\${G}"; run_check
expect_fail "gate step after new-db and deploy" "$gate_pat must come before the step running new-db"
expect_fail "gate step after deploy" "$gate_pat must come before the step running deploy"

real_root; mut app-deploy-one.yml '/name: Check host installers$/{n;d}'; run_check
expect_fail "gate step with no if:" "$gate_pat step needs exactly if: steps\\.live\\.outputs\\.go == 'true'"

real_root; mut app-deploy-one.yml '/name: Check host installers$/{n;s#.*#        if: always()#}'; run_check
expect_fail "gate step with if: always()" "$gate_pat step needs exactly if:"

real_root; mut app-deploy-one.yml "/name: Check host installers\$/{n;s#.*#        if: steps.live.outputs.go != 'false'#}"; run_check
expect_fail "gate step with a weakened if:" "$gate_pat step needs exactly if:"

real_root; mut app-deploy-one.yml '/name: Check host installers$/{n;s#$#\n        continue-on-error: true#}'; run_check
expect_fail "gate step with continue-on-error" "$gate_pat step must not set continue-on-error"

real_root; mut app-deploy-one.yml "${gate_range}"'s#(check-installer-stamps\.sh "\$rc" "\$out")#\1 || true#'; run_check
expect_fail "gate run with || true" "$gate_pat run: must not hold \\|\\| true"

real_root; mut app-deploy-one.yml "${gate_range}"'s#(check-installer-stamps\.sh "\$rc" "\$out")#\1 || :#'; run_check
expect_fail "gate run with || :" "$gate_pat run: must not hold \\|\\| true"

for tail in 'exit 0' 'rc=0' 'echo x'; do
  real_root; mut app-deploy-one.yml "${gate_range}"'s#(check-installer-stamps\.sh "\$rc" "\$out")#\1 || '"$tail"'#'; run_check
  expect_fail "gate call line with || $tail" "$gate_pat run: the check-installer-stamps\\.sh call line must not hold any \\|\\|"
done

real_root; mut app-deploy-one.yml "${gate_range}"'s#^( *)rc=0$#\1set +e\n\1rc=0#'; run_check
expect_fail "gate run with set +e" "$gate_pat run: must not hold \\|\\| true"

real_root; mut app-deploy-one.yml "${gate_range}"'s#"\$rc" "\$out"#"$out" "$rc"#'; run_check
expect_fail "gate run without the rc/out invocation" "$gate_pat run: must call check-installer-stamps\\.sh \"[\$]rc\" \"[\$]out\""

real_root; mut app-deploy-one.yml "${gate_range}"'s# \|\| rc=\$\?##'; run_check
expect_fail "gate run without the rc capture" "$gate_pat run: must capture the ssh status with \\|\\| rc=[\$]\\?"

real_root; mut app-deploy-one.yml '/name: Provision the database$/,/new-db/s#new-db "\$APP"#new-db "$APP"; echo check-installer-stamps.sh#'; run_check
expect_fail "a second step mentioning the gate script" "more than one deploy step mentions check-installer-stamps"

real_root; mut app-deploy-one.yml "${gate_range}"'{/< \/dev\/null/s@$@\n          # || true@}'; run_check
expect_pass "gate run with a commented # || true line"

# Rule 13: the Go cache. The real ci.yml passes (the first real_root case above); each violation fails.
save_cond_pat="needs exactly if: github.event_name == 'push' && github.ref == 'refs/heads/main'"
real_root; mut ci.yml "s#^(        if: )github.event_name == 'push' && github.ref == 'refs/heads/main'\$#\1github.ref == 'refs/heads/main'#"; run_check
expect_fail "cache/save without the push condition" "$save_cond_pat"

real_root; mut ci.yml "s#^(        if: )github.event_name == 'push' && github.ref == 'refs/heads/main'\$#\1github.event_name != 'pull_request'#"; run_check
expect_fail "cache/save on any non-PR event" "$save_cond_pat"

real_root; mut ci.yml "/^        if: github.event_name == 'push' && github.ref == 'refs\\/heads\\/main'\$/d"; run_check
expect_fail "cache/save with no condition at all" "$save_cond_pat"

real_root; mut ci.yml "s#^(        if: github.event_name == 'push' && github.ref == 'refs/heads/main')\$#\1 || true#"; run_check
expect_fail "cache/save widened with || true" "$save_cond_pat"

# Alternate step shapes the awk parser must also read: `- if:` as the first key, `- uses:` first with if: after it, and a
# `- uses:` save step at EOF (the last step of ci.yml) with no condition at all.
real_root; mut ci.yml "/^      - name: Save Go cache\$/d; s#^        if: github.event_name == 'push' && github.ref == 'refs/heads/main'\$#      - if: github.event_name != 'pull_request'#"; run_check
expect_fail "cache/save with '- if:' as the first key" "$save_cond_pat"

real_root; mut ci.yml "/^      - name: Save Go cache\$/{N;N;s#^[^\\n]*\\n[^\\n]*\\n *uses: (.*)\$#      - uses: \\1\\n        if: github.event_name != 'pull_request'#}"; run_check
expect_fail "cache/save with '- uses:' first and a widened if: after it" "$save_cond_pat"

real_root; mut ci.yml "/^      - name: Save Go cache\$/{N;N;s#^[^\\n]*\\n[^\\n]*\\n *uses: (.*)\$#      - uses: \\1#}"; run_check
expect_fail "a '- uses:' cache/save step at EOF with no condition" "$save_cond_pat"

real_root; mut ci.yml "s#actions/cache/save@#actions/cache@#"; run_check
expect_fail "the combined actions/cache action" "the combined actions/cache action is forbidden"

real_root; mut ci.yml "s#actions/cache/restore@#actions/cache@#"; run_check
expect_fail "the combined actions/cache action as the restore" "the combined actions/cache action is forbidden"

# Rule 15: the `ci` aggregator and the shard count. The real ci.yml passes (the first real_root case above).
real_root; mut ci.yml "s#^    if: always\\(\\)\$#    if: success()#"; run_check
expect_fail "ci job without always()" "the ci job needs exactly if: always\\(\\)"

real_root; mut ci.yml "s#^    needs: \\[lint, test\\]\$#    needs: [test]#"; run_check
expect_fail "ci job not needing lint" "the ci job must need lint"

real_root; mut ci.yml "s#^    needs: \\[lint, test\\]\$#    needs: [lint]#"; run_check
expect_fail "ci job not needing test" "the ci job must need test"

real_root; mut ci.yml "s#^    needs: \\[detect, ci\\]\$#    needs: detect#"; run_check
expect_fail "app-deploy not needing ci" "the app-deploy job must need ci"

real_root; mut ci.yml "s#^    needs: \\[detect, ci\\]\$#    needs: [ci, detect]#"; run_check
expect_pass "app-deploy needing ci in either order"

real_root; mut ci.yml "s#\\[ \"\\\$TEST_RESULT\" = success \\]#true#"; run_check
expect_fail "ci step not requiring the test result" "must require both needs.lint.result and needs.test.result"

real_root; mut ci.yml "s#shard: \\[1, 2, 3, 4\\]#shard: [1, 2, 3, 4, 5]#"; run_check
expect_fail "a 5-entry matrix with /4" "matrix shard: list must be exactly 1\\.\\.4"

real_root; mut ci.yml "s#matrix\\.shard \\}\\}/4#matrix.shard }}/3#"; run_check
expect_fail "/3 with a 4-entry matrix" "matrix shard: list must be exactly 1\\.\\.3"

real_root; mut ci.yml "s#test \\(\\$\\{\\{ matrix\\.shard \\}\\}/4\\)#test (\${{ matrix.shard }})#"; run_check
expect_fail "test job name without the shard count" "the test job name must show /4"

# Rule 16: every shard splits by the one resolved weights file. The real ci.yml passes (the first real_root case above).
real_root; mut ci.yml 's#^    needs: \[weights\]$#    needs: []#'; run_check
expect_fail "test job not needing weights" "the test job must need weights"

real_root; mut ci.yml '/TEST_SHARD_WEIGHTS:/d'; run_check
expect_fail "Test step without TEST_SHARD_WEIGHTS" "the Test step must set TEST_SHARD_WEIGHTS"

real_root; mut ci.yml '/name: Verify weights$/,/verify-weights\.sh/d'; run_check
expect_fail "no Verify weights step" "needs a Verify weights step calling platform/ci/verify-weights.sh"

real_root; mut ci.yml 's#verify-weights\.sh#verify-other.sh#'; run_check
expect_fail "Verify weights not calling verify-weights.sh" "needs a Verify weights step calling platform/ci/verify-weights.sh"

real_root; mut ci.yml '/name: Verify weights$/,/verify-weights\.sh/{H;d};/^      - name: Save Go cache$/{x;s/^\n//;G}'; run_check
expect_fail "Verify weights after the Test step" "the Verify weights step must come before the Test step"

real_root; mut ci.yml '/^          set -o pipefail$/d'; run_check
expect_fail "Test run without set -o pipefail" "set -o pipefail on a line before the \| tee pipe"

real_root; mut ci.yml 's#WEIGHTS: \$\{\{ needs\.weights\.outputs\.weights \}\}#WEIGHTS: x#'; run_check
expect_fail "Verify weights WEIGHTS not from the weights job" "must take WEIGHTS and WEIGHTS_SHA256 from needs\\.weights\\.outputs"

real_root; mut ci.yml 's#WEIGHTS_SHA256: \$\{\{ needs\.weights\.outputs\.weights_sha256 \}\}#WEIGHTS_SHA256: x#'; run_check
expect_fail "Verify weights WEIGHTS_SHA256 not from the weights job" "must take WEIGHTS and WEIGHTS_SHA256 from needs\\.weights\\.outputs"

# Rule 16, saved timings and merged weights: each weights-save part restore reads the path its shard saved from, and the two
# new save steps keep the rule-13 if:. Each if: mutation is anchored on its step name (the line after it is the step's 8-space
# if:), so the job-level if: is never touched.
real_root; mut ci.yml 's#shard-timings-s3\.txt#shard-timings-s3b.txt#'; run_check
expect_fail "weights-save part restore at a different path" "weights-save restore of part 3 must use path"

real_root; mut ci.yml 's#(key: shard-timings-\$\{\{ github\.run_id \}\}-)s4$#\1s3#'; run_check
expect_fail "weights-save restores shard 3 twice and shard 4 never" "must restore the shard-timings part of shard 4 exactly once"

real_root; mut ci.yml 's#(key: shard-timings-\$\{\{ github\.run_id \}\})-s1$#\1#'; run_check
expect_fail "weights-save part restore key without its -s<N> suffix" "must end in -s<N>"

real_root; mut ci.yml '/^      - name: Save shard timings$/,/^$/{/^          path:/d}'; run_check
expect_fail "Save shard timings without a path:" "needs a Save shard timings step with a path:"

real_root; mut ci.yml '/^      - name: Save shard timings$/{n;d}'; run_check
expect_fail "Save shard timings without its if:" "$save_cond_pat"

real_root; mut ci.yml "/^      - name: Save shard timings\$/{n;s#.*#        if: github.event_name != 'pull_request'#}"; run_check
expect_fail "Save shard timings on any non-PR event" "$save_cond_pat"

real_root; mut ci.yml '/^      - name: Save merged weights$/{n;d}'; run_check
expect_fail "Save merged weights without its if:" "$save_cond_pat"

real_root; mut ci.yml "/^      - name: Save merged weights\$/{n;s#.*#        if: github.ref == 'refs/heads/main'#}"; run_check
expect_fail "Save merged weights without the push condition" "$save_cond_pat"

# The merged file: the weights job's restore and weights-save's save must agree on path, key and restore-keys prefix.
real_root; mut ci.yml '/^      - name: Restore merged weights$/,/^      - name: Resolve weights$/s#^(          path: .*)/shard-weights\.txt$#\1/shard-weights-x.txt#'; run_check
expect_fail "weights job restores the merged weights from a different path" "Restore merged weights path .* must equal the weights-save Save merged weights path"

real_root; mut ci.yml 's#^            shard-weights-$#            shard-wts-#'; run_check
expect_fail "weights job restore-keys prefix drifted from the save key" "must start with the weights job restore-keys prefix"

# Smoothing: weights-save restores the previous weights and blends this run into them (7 reasons, each its own mutation).
prev_range='/^      - name: Restore previous weights$/,/^      - name: Merge weights$/'
real_root; mut ci.yml '/^      - name: Restore previous weights$/,/^            shard-weights-$/d'; run_check
expect_only "no Restore previous weights step" "weights-save needs a Restore previous weights step using actions/cache/restore"

real_root; mut ci.yml "${prev_range}s#^        uses: .*\$#        uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 \\# v7.0.1#"; run_check
expect_only "Restore previous weights not using actions/cache/restore" "weights-save needs a Restore previous weights step using actions/cache/restore"

real_root; mut ci.yml "${prev_range}s#^(          path: .*)/shard-weights\\.txt\$#\\1/shard-weights-x.txt#"; run_check
expect_only "Restore previous weights at a different path" "Restore previous weights path .* must equal the Save merged weights path"

real_root; mut ci.yml "${prev_range}s#^            shard-weights-\$#            shard-wts-#"; run_check
expect_only "Restore previous weights restore-keys prefix drifted" "Restore previous weights restore-keys prefix .* must equal the weights job restore-keys prefix"

real_root; mut ci.yml "${prev_range}s#^(            shard-weights-)\$#\\1\\n          fail-on-cache-miss: true#"; run_check
expect_only "Restore previous weights with fail-on-cache-miss" "Restore previous weights step must not set fail-on-cache-miss"

real_root; mut ci.yml '/^      - name: Blend weights$/,/^        run: .*save-weights\.sh/d'; run_check
expect_only "no Blend weights step" "weights-save needs a Blend weights step calling platform/ci/save-weights.sh"

real_root; mut ci.yml '/^      - name: Blend weights$/,/^        run: .*save-weights\.sh/{H;d};${G}'; run_check
expect_only "Blend weights moved after Save merged weights" "weights-save needs a Blend weights step calling platform/ci/save-weights.sh after"

real_root; mut ci.yml '/^      - name: Merge weights$/,/^          for n in 1 2 3 4/{H;d};/^      - name: Save merged weights$/{x;s/^\n//;G}'; run_check
expect_only "Blend weights moved before Merge weights" "weights-save needs a Blend weights step calling platform/ci/save-weights.sh after"

real_root; mut ci.yml "${prev_range}s#^(          key: shard-weights-)prev-(.*)\$#\\1\\2#"; run_check
expect_only "Restore previous weights key equal to the save key" "Restore previous weights key .* must not equal the Save merged weights key"

real_root; mut ci.yml '/^        run: platform\/ci\/save-weights\.sh/s#shard-timings-merged\.txt#shard-weights.txt#'; run_check
expect_only "Blend weights merged-file argument equal to prev" "Blend weights step.s prev and out arguments .* merged-file argument"

real_root; mut ci.yml '/^        run: platform\/ci\/save-weights\.sh/s#shard-weights\.txt"#shard-weights-old.txt"#'; run_check
expect_only "Blend weights prev argument differs from the save path" "Blend weights step.s prev and out arguments"

real_root; mut ci.yml '/^        run: platform\/ci\/save-weights\.sh/s#( "[^"]*shard-weights)\.txt"$#\1-old.txt"#'; run_check
expect_only "Blend weights out argument differs from the save path" "Blend weights step.s prev and out arguments"

real_root; mut ci.yml '/^        run: platform\/ci\/save-weights\.sh/s# "[^"]*shard-weights\.txt"$##'; run_check
expect_only "Blend weights with no out argument" "Blend weights step.s prev and out arguments"

real_root; mut ci.yml '/^        run: platform\/ci\/save-weights\.sh/s#$# extra#'; run_check
expect_only "Blend weights with a 4th argument" "Blend weights step.s prev and out arguments"

real_root; mut ci.yml '/^      - name: Restore previous weights$/,/^      - name: Merge weights$/{/^      - name: Merge weights$/!{H;d}};/^        run: .*save-weights\.sh/G'; run_check
expect_only "Blend weights before Restore previous weights" "weights-save needs a Blend weights step calling platform/ci/save-weights.sh after"

# The timing steps never fail a main shard, and the shards run the verified bytes.
real_root; mut ci.yml '/^      - name: Derive shard timings$/,/^      - name: Save shard timings$/{/^        continue-on-error: true$/d}'; run_check
expect_fail "Derive shard timings without continue-on-error" "the Derive shard timings step must exist with continue-on-error: true"

real_root; mut ci.yml 's#TEST_SHARD_WEIGHTS: \$\{\{ runner\.temp \}\}/weights\.txt#TEST_SHARD_WEIGHTS: platform/test/weights.txt#'; run_check
expect_fail "TEST_SHARD_WEIGHTS pointing at the checked-in file" "TEST_SHARD_WEIGHTS .* must equal the Verify weights destination"

# The lint only text-checks the pipefail contract; prove the exact `{ if ...; fi; } 2>&1 | tee` shape keeps the status.
pf_log="$tmp/pf.log"
rc=0; bash -c 'set -o pipefail; { if false; then :; else false; fi; } 2>&1 | tee "$1"' _ "$pf_log" > /dev/null || rc=$?
if [ "$rc" -ne 0 ]; then passed=$((passed + 1)); else failed=$((failed + 1)); echo "FAIL: the { if; fi; } | tee shape keeps a failing command's status (rc=$rc)"; fi
rc=0; bash -c 'set -o pipefail; { if false; then :; else true; fi; } 2>&1 | tee "$1"' _ "$pf_log" > /dev/null || rc=$?
if [ "$rc" -eq 0 ]; then passed=$((passed + 1)); else failed=$((failed + 1)); echo "FAIL: the same shape with a succeeding command exits 0 (rc=$rc)"; fi

rc=0; bash -c '{ if false; then :; else false; fi; } 2>&1 | tee "$1"' _ "$pf_log" > /dev/null || rc=$?
if [ "$rc" -eq 0 ]; then passed=$((passed + 1)); else failed=$((failed + 1)); echo "FAIL: without pipefail tee hides the failure, so the rule is needed (rc=$rc)"; fi

real_root; run_check
if grep -q 'actions/cache/save@' "$root/.github/workflows/ci.yml" && [ "$rc" -eq 0 ]; then passed=$((passed + 1)); else failed=$((failed + 1)); echo "FAIL: the real ci.yml has the guarded cache/save step and passes (rc=$rc)"; echo "$out"; fi

# CLI behaviour.
rc=0; out="$("$check" --bogus 2>&1)" || rc=$?
if [ "$rc" -eq 2 ]; then passed=$((passed + 1)); else failed=$((failed + 1)); echo "FAIL: unknown argument exits 2 (rc=$rc)"; fi
rc=0; out="$("$check" --root 2>&1)" || rc=$?
if [ "$rc" -eq 2 ]; then passed=$((passed + 1)); else failed=$((failed + 1)); echo "FAIL: missing --root value exits 2 (rc=$rc)"; fi

echo "check-workflows tests: $passed passed, $failed failed"
[ "$failed" -eq 0 ]
