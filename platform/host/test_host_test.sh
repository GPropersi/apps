#!/usr/bin/env bash
# Mocked test of platform/host/host-test.sh (the admin door of `make host-test`): ssh and docker are stubs on PATH that log
# their argv, git is real, running in a scratch repo. Asserts the exact ssh sequence of every verb, the dirty/clean tag and
# ref, the untracked-app.yaml refusal, the image-ID presence probe and that nothing reaches a host.
# SC1091: lib.sh is sourced by relative path. SC2154: out and rc are set by run_cmd from lib.sh.
# shellcheck disable=SC1091,SC2154
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=../test/lib.sh
. "$here/../test/lib.sh"

t_init

repo="$T_TMP/repo"
rm -rf "$repo"
mkdir -p "$repo/platform/host" "$repo/platform/testinstance/sink" "$repo/platform/testinstance/fakeaccess" "$repo/apps/foo"
cp -- "$here/host-test.sh" "$here/install-test-instance.sh" "$repo/platform/host/"
mkdir -p "$repo/platform/lint"
cp -- "$here/../lint/check-call-fixtures.sh" "$repo/platform/lint/"
printf 'FROM scratch\n' >"$repo/platform/testinstance/sink/Dockerfile"
printf 'FROM scratch\n' >"$repo/platform/testinstance/fakeaccess/Dockerfile"
printf 'FROM scratch\n' >"$repo/apps/foo/Dockerfile"
printf 'name: foo\n' >"$repo/apps/foo/app.yaml"
git -C "$repo" init -q
git -C "$repo" config user.email t@example.test
git -C "$repo" config user.name t
git -C "$repo" add -A
git -C "$repo" commit -q -m init
SHA="$(git -C "$repo" rev-parse HEAD)"
SHORT="$(git -C "$repo" rev-parse --short=12 HEAD)"
HT="$repo/platform/host/host-test.sh"

cat >"$STUB_BIN/ssh" <<'EOF'
#!/usr/bin/env bash
# one write per call line: `docker save | ssh docker load` runs both stubs at once, and piecemeal
# appends interleave into a garbled line
printf 'ssh %s\n' "$*" >>"$CALL_LOG"
if [ ! -t 0 ]; then cat >"$T_TMP/ssh-stdin-last"; fi
case "$*" in
  *"image inspect"*)
    if [ -f "$T_TMP/probe-ssh-fail" ]; then echo "ssh: connect failed" >&2; exit 255; fi
    [ ! -f "$T_TMP/probe-out" ] || cat "$T_TMP/probe-out"
    exit "$(cat "$T_TMP/probe-rc" 2>/dev/null || echo 0)"
    ;;
esac
[ ! -f "$T_TMP/ssh-fail" ] || exit 255
case "$*" in *"docker load"*) [ ! -f "$T_TMP/load-fail" ] || exit 1 ;; esac
exit 0
EOF
chmod +x "$STUB_BIN/ssh"

cat >"$STUB_BIN/docker" <<'EOF'
#!/usr/bin/env bash
printf 'docker %s\n' "$*" >>"$CALL_LOG"
case "$1" in
  build)
    [ ! -f "$T_TMP/build-fail" ] || exit 1
    # an edit made while the (minutes-long) build runs
    [ ! -f "$T_TMP/corrupt-fixture" ] || printf '{not json' >"$(cat "$T_TMP/corrupt-fixture")"
    ;;
  image) printf 'sha256:%s\n' "$(printf '%s' "$5" | sha256sum | cut -c1-64)" ;;
  save) printf 'tarball-%s\n' "$2" ;;
esac
exit 0
EOF
chmod +x "$STUB_BIN/docker"
export T_TMP

ht() { run_cmd env PATH="$STUB_BIN:$PATH" "$HT" "$@"; }
id_of() { printf 'sha256:%s' "$(printf '%s' "$1" | sha256sum | cut -c1-64)"; }
ssh_lines() { grep '^ssh ' "$CALL_LOG" || true; }
ssh_count() { grep -c '^ssh ' "$CALL_LOG" || true; }
SSH="ssh -o BatchMode=yes -- alias"
HS=/opt/platform/test-instance/test-instance.sh

# ---- usage and passthrough ----
t_reset_calls
ht
expect_rc "no arguments is a usage error" 2
ht --host alias
expect_rc "no verb is a usage error" 2
ht --host alias bogus
expect_rc "an unknown verb is a usage error" 2
ht --host '-oProxyCommand=x' status
expect_rc "an option-looking host is refused" 2
ht --host alias down '--app;x'
expect_rc "a non-token word is refused" 2
ht --host alias job-run birthdays
expect_rc "job-run without a job is a usage error" 2
expect_eq "usage errors make no ssh or docker call" "$(t_calls)" ""

t_reset_calls
ht --host alias job-run birthdays reminder-scan --at 2026-12-15T07:00:00-08:00
expect_rc "job-run passes through" 0
expect_eq "job-run is exactly one ssh call with separate arguments" "$(t_calls)" "$SSH sudo -n $HS job-run birthdays reminder-scan --at 2026-12-15T07:00:00-08:00"
t_reset_calls
ht --host alias down
expect_eq "down is one ssh call, no install first" "$(t_calls)" "$SSH sudo -n $HS down"
t_reset_calls
ht --host alias down --app birthdays
expect_eq "down --app passes through" "$(t_calls)" "$SSH sudo -n $HS down --app birthdays"
t_reset_calls
ht --host alias status
expect_eq "status is one ssh call, no install first" "$(t_calls)" "$SSH sudo -n $HS status"
t_reset_calls
ht --host alias install
expect_eq "install is one ssh call streaming the installer" "$(t_calls)" "$SSH bash -s -- install"
expect_eq "install streams install-test-instance.sh" "$(cmp -s "$T_TMP/ssh-stdin-last" "$repo/platform/host/install-test-instance.sh" && echo same)" "same"

# ---- up: refusals before any build ----
t_reset_calls
ht --host alias up
expect_rc "up without an app is a usage error" 2
ht --host alias up 'Bad_App'
expect_rc "up with a bad app name is refused" 1
ht --host alias up foo-test
expect_rc "up with a -test name is refused" 1
ht --host alias up nope
expect_rc "up with an app that has no app.yaml is refused" 1
mkdir -p "$repo/apps/bar"
printf 'FROM scratch\n' >"$repo/apps/bar/Dockerfile"
printf 'name: bar\n' >"$repo/apps/bar/app.yaml"
ht --host alias up bar
expect_rc "up with an untracked app.yaml is refused" 1
expect_out_has "the untracked app.yaml is named" "apps/bar/app.yaml is not tracked"
expect_eq "refusals make no ssh or docker call" "$(t_calls)" ""
rm -rf "$repo/apps/bar"

# ---- up: clean tree, nothing on the host ----
t_reset_calls
rm -f "$T_TMP/probe-out" "$T_TMP/probe-rc"
ht --host alias up foo
expect_rc "a clean up succeeds" 0
APP_ID="$(id_of "platform-test/foo:$SHORT")"
SINK_ID="$(id_of "platform-test/sink:$SHORT")"
ACCESS_ID="$(id_of "platform-test/access:$SHORT")"
expect_eq "the ssh sequence is install, probe, load x3, up" "$(ssh_lines)" "$SSH bash -s -- install
$SSH sudo -n docker image inspect --format '{{.Id}}' $APP_ID $SINK_ID $ACCESS_ID
$SSH sudo -n docker load
$SSH sudo -n docker load
$SSH sudo -n docker load
$SSH sudo -n $HS up foo --image $APP_ID --sink-image $SINK_ID --access-image $ACCESS_ID --ref $SHA"
expect_calls_has "the access image is built from the fakeaccess Dockerfile" "-t platform-test/access:$SHORT $repo/platform/testinstance/fakeaccess"
expect_calls_has "the access image is saved" "docker save platform-test/access:$SHORT"
expect_calls_has "the app image is built for arm64 from its Dockerfile" "docker build --platform linux/arm64 -f $repo/apps/foo/Dockerfile -t platform-test/foo:$SHORT $repo/apps/foo"
expect_calls_has "the sink image is built from the sink Dockerfile" "-t platform-test/sink:$SHORT $repo/platform/testinstance/sink"
expect_calls_has "the app image is saved" "docker save platform-test/foo:$SHORT"
expect_calls_has "the sink image is saved" "docker save platform-test/sink:$SHORT"
expect_eq "app.yaml reaches the host up on stdin" "$(cat "$T_TMP/ssh-stdin-last")" "name: foo"
l_install="$(grep -n 'bash -s -- install' "$CALL_LOG" | head -n 1 | cut -d: -f1)"
l_probe="$(grep -n 'image inspect --format' "$CALL_LOG" | grep ssh | head -n 1 | cut -d: -f1)"
l_up="$(grep -n " up foo " "$CALL_LOG" | head -n 1 | cut -d: -f1)"
if [ "$l_install" -lt "$l_probe" ] && [ "$l_probe" -lt "$l_up" ]; then _pass; else _fail "install, then probe, then up" "$l_install $l_probe $l_up"; fi

# ---- up: images the host already has are not re-shipped ----
t_reset_calls
printf '%s\n%s\n' "$APP_ID" "$ACCESS_ID" >"$T_TMP/probe-out"
echo 1 >"$T_TMP/probe-rc"
ht --host alias up foo
expect_rc "up with images present succeeds despite the probe's rc 1" 0
expect_eq "only the missing image is loaded" "$(grep -c 'docker load' "$CALL_LOG")" "1"
expect_calls_has "the sink is the one shipped" "docker save platform-test/sink:$SHORT"
expect_calls_lacks "the present app image is not saved" "docker save platform-test/foo:$SHORT"
expect_calls_lacks "the present access image is not saved" "docker save platform-test/access:$SHORT"
t_reset_calls
printf '%s\n%s\n%s\n' "$APP_ID" "$SINK_ID" "$ACCESS_ID" >"$T_TMP/probe-out"
echo 0 >"$T_TMP/probe-rc"
ht --host alias up foo
expect_rc "up with all images present succeeds" 0
expect_eq "no image is loaded when the host has all three" "$(grep -c 'docker load' "$CALL_LOG")" "0"
expect_eq "the sequence is install, probe, up" "$(ssh_count)" "3"
rm -f "$T_TMP/probe-out" "$T_TMP/probe-rc"

# ---- up: a dirty tree ----
printf 'name: foo\nport: 8080\n' >"$repo/apps/foo/app.yaml"
t_reset_calls
ht --host alias up foo
expect_rc "a dirty up succeeds" 0
DAPP_ID="$(id_of "platform-test/foo:$SHORT-dirty")"
expect_calls_has "the dirty image tag carries -dirty" "-t platform-test/foo:$SHORT-dirty"
expect_calls_has "the dirty ref is passed" "--ref $SHA-dirty"
expect_calls_has "the dirty image id is passed" "--image $DAPP_ID"
git -C "$repo" checkout -q -- apps/foo/app.yaml
printf 'untracked\n' >"$repo/scratch-outside.txt"
t_reset_calls
ht --host alias up foo
expect_calls_lacks "an untracked file outside the build contexts does not make the tree dirty" "-dirty"
expect_eq "a clean tree passes the bare sha as the ref" "$(ssh_lines | tail -n 1 | sed 's/.* --ref //')" "$SHA"
rm -f "$repo/scratch-outside.txt"
printf 'untracked\n' >"$repo/apps/foo/scratch.txt"
t_reset_calls
ht --host alias up foo
expect_calls_has "an untracked file inside the app context marks the tree dirty" "--ref $SHA-dirty"
rm -f "$repo/apps/foo/scratch.txt"

# ---- up: failures ----
touch "$T_TMP/build-fail"
t_reset_calls
ht --host alias up foo
expect_rc "a failed build fails up" 1
expect_out_has "the failed build is named" "image build failed"
expect_calls_lacks "no up after a failed build" "$HS up"
rm -f "$T_TMP/build-fail"
touch "$T_TMP/probe-ssh-fail"
t_reset_calls
ht --host alias up foo
expect_rc "an ssh failure during the image probe fails up" 1
expect_out_has "the probe failure is named" "failed during the image probe"
expect_calls_lacks "no up after a failed probe" "$HS up"
rm -f "$T_TMP/probe-ssh-fail"
touch "$T_TMP/load-fail"
t_reset_calls
ht --host alias up foo
expect_rc "a failed docker load fails up" 1
expect_out_has "the failed shipping is named" "shipping platform-test/"
expect_calls_lacks "no up after a failed load" "$HS up"
rm -f "$T_TMP/load-fail"
touch "$T_TMP/ssh-fail"
ht --host alias status
expect_rc "an ssh failure passes through as non-zero" 255
rm -f "$T_TMP/ssh-fail"

# ---- up: a fixture corrupted during the build is caught by the post-build recheck ----
mkdir -p "$repo/apps/foo/testdata/calls"
printf '{"a":1}\n' >"$repo/apps/foo/testdata/calls/body.json"
git -C "$repo" add -A
git -C "$repo" commit -q -m fixture
printf '%s' "$repo/apps/foo/testdata/calls/body.json" >"$T_TMP/corrupt-fixture"
t_reset_calls
ht --host alias up foo
expect_rc "a fixture corrupted during the build fails up" 1
expect_out_has "the post-build recheck is named" "changed during the build"
expect_calls_lacks "no put-call is shipped after the recheck fails" "put-call"
rm -f "$T_TMP/corrupt-fixture"

t_finish
