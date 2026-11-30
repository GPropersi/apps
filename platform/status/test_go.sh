#!/usr/bin/env bash
# test-class: heavy
# test_go.sh: the status page and alerter's Go unit tests with the pinned toolchain. Forces GOTOOLCHAIN=go<GO_VERSION>
# via platform/jobs/go-env.sh (the one Go pin for every module), sets CGO_ENABLED=1 (-race needs cgo) and FAILS, never
# skips, when Go or a C compiler is missing or the resolved Go version differs from GO_VERSION.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"

# shellcheck source=../jobs/go-env.sh disable=SC1091
. "$here/../jobs/go-env.sh" || { echo "test_go: FAIL: the pinned Go toolchain is not usable" >&2; exit 1; }

export CGO_ENABLED=1
if ! command -v "${CC:-gcc}" > /dev/null 2>&1 && ! command -v clang > /dev/null 2>&1; then
  echo "test_go: FAIL: no C compiler on PATH (go test -race needs cgo)" >&2
  exit 1
fi

cd "$here"
echo "test_go: go$GO_VERSION, go test -race -count=1 ./..."
go test -race -count=1 ./...
