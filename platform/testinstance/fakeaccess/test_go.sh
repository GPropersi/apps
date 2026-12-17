#!/usr/bin/env bash
# test-class: heavy
# test_go.sh: the fake Access issuer's Go unit tests with the pinned toolchain. Forces GOTOOLCHAIN=go<GO_VERSION>
# via platform/jobs/go-env.sh (the one Go pin for every module), sets CGO_ENABLED=1 (-race needs cgo) and FAILS, never
# skips, when Go or a C compiler is missing or the resolved Go version differs from GO_VERSION.
# The verifier test drives the template's real NewAccessVerifier. Go's internal-package rule forbids importing it from
# this module, so the test copies templates/go-react/internal/platform/access.go (plus testdata/accessclient_stub.go,
# the two names access.go takes from the template's config.go) to internal/accessclient/ for the run and removes it on
# exit; the tests that need it carry the `accessclient` build tag.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"

# shellcheck source=../../jobs/go-env.sh disable=SC1091
. "$here/../../jobs/go-env.sh" || { echo "test_go: FAIL: the pinned Go toolchain is not usable" >&2; exit 1; }

export CGO_ENABLED=1
if ! command -v "${CC:-gcc}" > /dev/null 2>&1 && ! command -v clang > /dev/null 2>&1; then
  echo "test_go: FAIL: no C compiler on PATH (go test -race needs cgo)" >&2
  exit 1
fi

src="$here/../../../templates/go-react/internal/platform/access.go"
[ -f "$src" ] || { echo "test_go: FAIL: $src is missing" >&2; exit 1; }
copy="$here/internal/accessclient"
trap 'rm -rf "$copy"' EXIT
mkdir -p "$copy"
cp "$src" "$copy/access.go"
cp "$here/testdata/accessclient_stub.go" "$copy/stub.go"

cd "$here"
# The Dockerfile COPY list is hand-kept: it must name every non-test Go source of the module.
want_srcs="$(find . -maxdepth 1 -name '*.go' ! -name '*_test.go' -printf '%f\n' | LC_ALL=C sort | paste -sd' ' -)"
have_srcs="$(awk '$1 == "COPY" && $2 ~ /\.go$/ { for (i = 2; i < NF; i++) print $i }' Dockerfile | LC_ALL=C sort | paste -sd' ' -)"
if [ "$want_srcs" != "$have_srcs" ]; then
  echo "test_go: FAIL: Dockerfile COPY names '$have_srcs', the module's sources are '$want_srcs'" >&2
  exit 1
fi
echo "test_go: go vet -tags accessclient ./..."
go vet -tags accessclient ./...
echo "test_go: go$GO_VERSION, go test -race -count=1 -tags accessclient ./..."
go test -race -count=1 -tags accessclient ./...
