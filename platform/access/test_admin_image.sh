#!/usr/bin/env bash
# test-class: docker
# The admin portal image as built on the host (Docker-gated). Builds `--target portal` from a temp context holding only
# the Dockerfile and the COPY sources of the `build` and `portal-build` stages (the host build context holds only
# embedded files), which proves no CLI file (cmd/access-user, internal/audit, internal/membership) is needed, then:
#   - the image declares USER 65532:65532 and runs with a read-only root as uid 65532 (flags as compose runs it);
#   - `serve` exits non-zero when admin-access.env is absent, naming the file;
#   - `/admin-portal healthcheck` runs inside the distroless image (it fails against no server, which is fine);
#   - the group-write proof: the distroless image has no shell and the portal has no state-dir code until a later step,
#     so the `build` stage image (it has a shell) runs with the same uid/gid/flags against a fixture state dir
#     (root:64325 2770 holding a root:64325 0660 file): an append succeeds with --group-add 64325 and fails without it;
#   - `--target cli-export` from the full context still yields exactly access-user.
#
# Without Docker the test skips loudly (exit 0) unless REQUIRE_DOCKER=1, which makes a missing Docker a failure.
#   REQUIRE_DOCKER=1 bash platform/access/test_admin_image.sh > /tmp/claude/admin-image.txt 2>&1
# A registry pull error or `go mod download` failure is a network problem, not an image bug.
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
name="$(basename "$0")"
tag_prefix="psimg-$$-$RANDOM"
portal_tag="$tag_prefix-portal"
builder_tag="$tag_prefix-builder"
noenv_ctr="$tag_prefix-noenv"
hc_ctr="$tag_prefix-hc"
ro_ctr="$tag_prefix-ro"
append_ctr="$tag_prefix-append"
noappend_ctr="$tag_prefix-noappend"
tmp=""
rc=0

# dk: every docker call is bounded (DK_TIMEOUT seconds, default 120; builds pass 900), so a wedged daemon names its step
# instead of hanging the suite.
dk() { timeout -k 5 "${DK_TIMEOUT:-120}" docker "$@"; }

# shellcheck disable=SC2329  # invoked by the EXIT trap
cleanup() {
  dk rm -f "$noenv_ctr" "$hc_ctr" "$ro_ctr" "$append_ctr" "$noappend_ctr" > /dev/null 2>&1
  # the fixture state directory was chowned to root:64325 by a container; hand it back so rm -rf can remove it
  if [ -n "$tmp" ] && [ -d "$tmp/state" ]; then
    dk run --rm --user 0:0 --entrypoint sh -v "$tmp/state:/d" "$builder_tag" -c "chown -R $(id -u):$(id -g) /d" > /dev/null 2>&1
  fi
  if [ -n "$tmp" ] && [ -d "$tmp/token" ]; then
    dk run --rm --user 0:0 --entrypoint sh -v "$tmp/token:/d" "$builder_tag" -c "chown -R $(id -u):$(id -g) /d" > /dev/null 2>&1
  fi
  dk rmi -f "$portal_tag" "$builder_tag" > /dev/null 2>&1
  [ -z "$tmp" ] || rm -rf "$tmp"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

pass() { echo "PASS: $1"; }
fail() { echo "FAIL: $1"; [ -z "${2:-}" ] || printf '  %s\n' "$2"; rc=1; }

if ! command -v docker > /dev/null 2>&1 || ! docker info > /dev/null 2>&1; then
  if [ "${REQUIRE_DOCKER:-0}" = 1 ]; then
    echo "FAIL: $name: docker is not available and REQUIRE_DOCKER=1"
    exit 1
  fi
  echo "SKIP: $name: docker is not available (set REQUIRE_DOCKER=1 to make this a failure)"
  exit 0
fi

tmp="$(mktemp -d)" || { echo "FAIL: $name: mktemp failed"; exit 1; }
chmod 755 "$tmp"

# ---- the temp context: the Dockerfile plus the COPY sources of the build and portal-build stages only ----
ctx="$tmp/ctx"
mkdir -p "$ctx"
cp "$here/Dockerfile" "$ctx/Dockerfile"
srcs="$(awk '
  /^FROM[ \t]/ { stage = ($3 == "AS" || $3 == "as") ? $4 : $2; next }
  /^COPY[ \t]/ && $2 !~ /^--from=/ && (stage == "build" || stage == "portal-build") { for (i = 2; i < NF; i++) if ($i !~ /^--/) print $i }
' "$here/Dockerfile")"
[ -n "$srcs" ] || { echo "FAIL: $name: no COPY sources found in the build and portal-build stages"; exit 1; }
while IFS= read -r src; do
  mkdir -p "$ctx/$(dirname "$src")"
  cp "$here/$src" "$ctx/$src" || { echo "FAIL: $name: COPY source $src is missing"; exit 1; }
done <<<"$srcs"
if [ -e "$ctx/cmd/access-user" ] || [ -e "$ctx/internal/audit" ] || [ -e "$ctx/internal/membership" ]; then
  echo "FAIL: $name: the temp context holds a CLI-only source (the build and portal-build COPY lists name one)"
  exit 1
fi

# ---- build (the portal image, and the build stage for its shell, used to set ownership and for the group proof) ----
if DOCKER_BUILDKIT=1 DK_TIMEOUT=900 dk build --target portal --build-arg VERSION=test -t "$portal_tag" "$ctx" > "$tmp/build.log" 2>&1; then
  pass "the portal image builds from a context holding no cmd/access-user, internal/audit or internal/membership file"
else
  echo "FAIL: the portal image does not build (a COPY failed: file not found means a portal import was missed in the COPY list; a pull error is a network problem)"
  tail -n 25 "$tmp/build.log"
  exit 1
fi
if ! DOCKER_BUILDKIT=1 DK_TIMEOUT=900 dk build --target build -t "$builder_tag" "$ctx" > "$tmp/build-builder.log" 2>&1; then
  echo "FAIL: the build stage does not build"
  tail -n 25 "$tmp/build-builder.log"
  exit 1
fi

# run_portal <container> [docker run flags...] <image> <args>: the container flags compose gives the portal (the root is read-only, nothing is writable but /tmp).
run_portal() {
  local ctr="$1"
  shift
  dk run --name "$ctr" --user 65532:65532 --read-only --tmpfs /tmp --cap-drop ALL \
    --security-opt no-new-privileges:true --memory 48m --group-add 64325 \
    -e PLATFORM_DOMAIN=example.test "$@"
}

if [ "$(dk inspect --format '{{.Config.User}}' "$portal_tag")" = "65532:65532" ]; then
  pass "the image declares USER 65532:65532"
else
  fail "the image must declare USER 65532:65532"
fi

# ---- no admin-access.env: serve exits non-zero, naming the file ----
mkdir -p "$tmp/access-empty"
chmod 755 "$tmp/access-empty"
out="$(DK_TIMEOUT=60 run_portal "$noenv_ctr" -v "$tmp/access-empty:/etc/platform/admin-portal:ro" "$portal_tag" serve 2>&1)"
prc=$?
if [ "$prc" -ne 0 ] && [ "$prc" -ne 124 ] && grep -qF 'admin-access.env' <<<"$out"; then
  pass "serve exits non-zero without admin-access.env and names the file"
else
  fail "serve must exit non-zero without admin-access.env and name it (rc=$prc)" "$out"
fi
dk rm -f "$noenv_ctr" > /dev/null 2>&1

# ---- the healthcheck subcommand exists in the distroless image; it fails against no server ----
out="$(DK_TIMEOUT=60 run_portal "$hc_ctr" "$portal_tag" healthcheck 2>&1)"
hrc=$?
if [ "$hrc" -ne 124 ] && grep -qF 'healthcheck failed' <<<"$out"; then
  pass "/admin-portal healthcheck runs inside the distroless image (rc=$hrc against no server)"
else
  fail "/admin-portal healthcheck must run and report 'healthcheck failed' against no server (rc=$hrc)" "$out"
fi
dk rm -f "$hc_ctr" > /dev/null 2>&1

# ---- read-only root, uid 65532: a long-lived container, inspected ----
# The healthcheck against no server exits, so keep a container up with a serve that has its config. The fake values
# never reach Cloudflare: the verifier is lazy and nothing here sends a request with a JWT.
mkdir -p "$tmp/access"
chmod 755 "$tmp/access"
printf 'ACCESS_TEAM_DOMAIN=fake-team.cloudflareaccess.com\nACCESS_AUD=fake-audience-tag\n' > "$tmp/access/admin-access.env"
chmod 644 "$tmp/access/admin-access.env"
# The portal also reads the token directory once at startup (root:64325 0750, files root:64325 0640). Fake values only.
mkdir -p "$tmp/token"
chmod 755 "$tmp/token"
printf 'fake_token_for_the_image_test_0123456789\n' > "$tmp/token/token"
printf 'ACCESS_ACCOUNT_ID=00000000000000000000000000000000\nACCESS_GROUP_ID=00000000-0000-4000-8000-000000000001\nACCESS_ADMIN_GROUP_ID=00000000-0000-4000-8000-000000000002\n' > "$tmp/token/group.env"
if ! dk run --rm --user 0:0 --entrypoint sh -v "$tmp/token:/d" "$builder_tag" \
  -c 'chown 0:64325 /d /d/token /d/group.env && chmod 0750 /d && chmod 0640 /d/token /d/group.env' > "$tmp/chown-token.log" 2>&1; then
  fail "could not set the ownership of the fixture token directory" "$(cat "$tmp/chown-token.log")"
  exit 1
fi
if run_portal "$ro_ctr" -d -v "$tmp/access:/etc/platform/admin-portal:ro" -v "$tmp/token:/etc/platform/access-token:ro" "$portal_tag" serve > "$tmp/ro-run.log" 2>&1; then
  sleep 2
  if [ "$(dk inspect --format '{{.HostConfig.ReadonlyRootfs}}' "$ro_ctr")" = true ]; then
    pass "the root filesystem is read-only"
  else
    fail "the root filesystem must be read-only (HostConfig.ReadonlyRootfs)"
  fi
  state="$(dk inspect --format '{{.State.Running}}' "$ro_ctr" 2> /dev/null)"
  if [ "$state" = true ]; then
    uids="$(dk top "$ro_ctr" 2> /dev/null | awk 'NR > 1 { print $1 }' | sort -u | tr '\n' ' ')"
    if [ "$uids" = "65532 " ]; then pass "the portal runs as uid 65532"; else fail "the portal must run as uid 65532 (got: $uids)"; fi
  else
    fail "the portal container did not stay up with a valid admin-access.env" "$(dk logs "$ro_ctr" 2>&1 | tail -n 10)"
  fi
else
  fail "the portal container did not start" "$(cat "$tmp/ro-run.log")"
fi
dk rm -f "$ro_ctr" > /dev/null 2>&1

# ---- the group-write proof: root:64325 2770 state directory, root:64325 0660 file ----
mkdir -p "$tmp/state"
chmod 755 "$tmp/state"
: > "$tmp/state/audit.log"
if ! dk run --rm --user 0:0 --entrypoint sh -v "$tmp/state:/d" "$builder_tag" \
  -c 'chown 0:64325 /d /d/audit.log && chmod 2770 /d && chmod 0660 /d/audit.log' > "$tmp/chown.log" 2>&1; then
  fail "could not set the ownership of the fixture state directory" "$(cat "$tmp/chown.log")"
  exit 1
fi
run_append() {
  local ctr="$1"
  shift
  DK_TIMEOUT=60 dk run --name "$ctr" --user 65532:65532 "$@" --read-only --tmpfs /tmp --cap-drop ALL \
    --security-opt no-new-privileges:true --memory 48m --entrypoint sh \
    -v "$tmp/state:/var/lib/platform/access" "$builder_tag" -c 'echo line >> /var/lib/platform/access/audit.log'
}
if out="$(run_append "$append_ctr" --group-add 64325 2>&1)"; then
  pass "uid/gid 65532:65532 with --group-add 64325 can append to the root:64325 0660 file in the 2770 state directory"
else
  fail "an append with --group-add 64325 must succeed" "$out"
fi
dk rm -f "$append_ctr" > /dev/null 2>&1
if out="$(run_append "$noappend_ctr" 2>&1)"; then
  fail "an append without --group-add must fail (the group is what grants the write)"
else
  pass "the same append without --group-add fails"
fi
dk rm -f "$noappend_ctr" > /dev/null 2>&1

# ---- the CLI export still yields exactly access-user, built from the full context ----
mkdir -p "$tmp/cli-out"
if DOCKER_BUILDKIT=1 DK_TIMEOUT=900 dk build --target cli-export --output "type=local,dest=$tmp/cli-out" "$here" > "$tmp/build-cli.log" 2>&1; then
  if [ "$(find "$tmp/cli-out" -mindepth 1 -printf '%f\n' | tr '\n' ' ')" = "access-user " ]; then
    pass "--target cli-export yields exactly access-user"
  else
    fail "--target cli-export must yield exactly access-user" "$(find "$tmp/cli-out" -mindepth 1 -printf '%f\n' | tr '\n' ' ')"
  fi
else
  echo "FAIL: --target cli-export does not build"
  tail -n 25 "$tmp/build-cli.log"
  rc=1
fi

exit "$rc"
