#!/usr/bin/env bash
# test-class: heavy
# test_go.sh: the recording notifs sink's Go unit tests with the pinned toolchain. Forces GOTOOLCHAIN=go<GO_VERSION>
# via platform/jobs/go-env.sh (the one Go pin for every module), sets CGO_ENABLED=1 (-race needs cgo) and FAILS, never
# skips, when Go or a C compiler is missing or the resolved Go version differs from GO_VERSION.
# The client test drives the template's real NotifsClient. Go's internal-package rule forbids importing it from this
# module, so the test copies templates/go-react/internal/platform/notifs.go to internal/notifsclient/ for the run (and
# removes it on exit); the tests that need it carry the `notifsclient` build tag.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"

# shellcheck source=../../jobs/go-env.sh disable=SC1091
. "$here/../../jobs/go-env.sh" || { echo "test_go: FAIL: the pinned Go toolchain is not usable" >&2; exit 1; }

export CGO_ENABLED=1
if ! command -v "${CC:-gcc}" > /dev/null 2>&1 && ! command -v clang > /dev/null 2>&1; then
  echo "test_go: FAIL: no C compiler on PATH (go test -race needs cgo)" >&2
  exit 1
fi

src="$here/../../../templates/go-react/internal/platform/notifs.go"
[ -f "$src" ] || { echo "test_go: FAIL: $src is missing" >&2; exit 1; }
copy="$here/internal/notifsclient"
trap 'rm -rf "$copy"' EXIT
mkdir -p "$copy"
cp "$src" "$copy/notifs.go"

cd "$here"
# The Dockerfile COPY list is hand-kept: it must name every non-test Go source of the module.
want_srcs="$(find . -maxdepth 1 -name '*.go' ! -name '*_test.go' -printf '%f\n' | LC_ALL=C sort | paste -sd' ' -)"
have_srcs="$(awk '$1 == "COPY" && $2 ~ /\.go$/ { for (i = 2; i < NF; i++) print $i }' Dockerfile | LC_ALL=C sort | paste -sd' ' -)"
if [ "$want_srcs" != "$have_srcs" ]; then
  echo "test_go: FAIL: Dockerfile COPY names '$have_srcs', the module's sources are '$want_srcs'" >&2
  exit 1
fi
echo "test_go: go vet -tags notifsclient ./..."
go vet -tags notifsclient ./...
echo "test_go: go$GO_VERSION, go test -race -count=1 -tags notifsclient ./..."
go test -race -count=1 -tags notifsclient ./...
