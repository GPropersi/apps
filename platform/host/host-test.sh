#!/usr/bin/env bash
# host-test.sh: the admin door to the throwaway test instance on the app host, run from here (a worktree is fine).
# `make host-test HOST=<alias> ARGS="<verb> ..."` calls this as: host-test.sh --host <alias> <verb> [args...].
#
# Usage: host-test.sh --host ALIAS install
#        host-test.sh --host ALIAS up <app>
#        host-test.sh --host ALIAS down [--app <app>]
#        host-test.sh --host ALIAS status
#        host-test.sh --host ALIAS job-run <app> <job> [--at <RFC3339 instant>]
# Exit: 0 ok | 1 refused or failed (the reason is named) | 2 usage error. ssh and docker failures pass through as 1.
#
# install: one ssh call, which streams install-test-instance.sh (it places the host script and the reaper units).
# up <app>: refuses an app whose apps/<app>/app.yaml is not tracked (before any ssh or build), then
#   1. install (its own ssh call, so the installed host script matches this checkout),
#   2. builds the app image for linux/arm64 from this checkout (apps/<app>/Dockerfile, context apps/<app>, no build args:
#      the same as the CI build) tagged platform-test/<app>:<shortsha>, the sink image platform-test/sink:<shortsha> and the
#      fake Access issuer image platform-test/access:<shortsha>;
#      a tree with uncommitted changes to tracked files is tagged <shortsha>-dirty and passes --ref <sha>-dirty,
#   3. one ssh probe for which of the three full image ids (sha256:<64 hex>) the host already has,
#   4. `docker save | ssh sudo -n docker load` for each image the host does not have,
#   5. the installed `up`, with app.yaml on stdin,
#   6. one `put-call <app> <name>` ssh call per tracked apps/<app>/testdata/calls/<name>.json (body on stdin). The fixtures are
#      checked first, before any ssh or build (platform/lint/check-call-fixtures.sh). A failing put-call stops `up` non-zero,
#      names the fixture, ships no later one and leaves the instance up (no down).
# down, status and job-run are exactly one ssh call each (no install first).
# Every ARGS word is re-parsed by the remote shell as root, so each must be a plain token (letters, digits and . _ : + @ = / -).
#
# Env (tests only): HT_PLATFORM (default linux/arm64).
set -euo pipefail
export LC_ALL=C

readonly HOST_SCRIPT="/opt/platform/test-instance/test-instance.sh"
readonly APP_RE='^[a-z][a-z0-9-]{1,30}$'
readonly APP_MAX=26
readonly ID_RE='^sha256:[0-9a-f]{64}$'
readonly TOKEN_RE='^[A-Za-z0-9._:+@=/-]+$'
readonly PLATFORM="${HT_PLATFORM:-linux/arm64}"

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$(cd "$here/../.." && pwd)"

err() { printf '%s\n' "$1" >&2; }
usage() {
  err "usage: host-test.sh --host <alias> install | up <app> | down [--app <app>] | status | job-run <app> <job> [--at <RFC3339>]"
  exit 2
}
die() { err "host-test: $1"; exit 1; }

HOST=""
if [ "${1:-}" = "--host" ]; then
  [ "$#" -ge 2 ] && [ -n "$2" ] || usage
  HOST="$2"
  shift 2
fi
[ -n "$HOST" ] || usage
case "$HOST" in -*) err "host-test: refusing option-looking host: $HOST"; exit 2 ;; esac
[ "$#" -ge 1 ] || usage
verb="$1"
shift

for w in "$@"; do
  [[ "$w" =~ $TOKEN_RE ]] || { err "host-test: argument '$w' is not a plain token"; exit 2; }
done

remote() { ssh -o BatchMode=yes -- "$HOST" "$@"; }

app_problem() { # <app>: prints why it cannot be an app name
  if ! [[ "$1" =~ $APP_RE ]]; then printf 'the app name must match %s' "$APP_RE"; return 0; fi
  if [ "${#1}" -gt "$APP_MAX" ]; then printf 'the app name is over %s characters' "$APP_MAX"; return 0; fi
  case "$1" in *-test) printf 'the app name already ends in -test' ;; *) ;; esac
}

do_install() {
  "$here/install-test-instance.sh" install --host "$HOST"
}

local_id() { # <tag>
  local id
  id="$(docker image inspect --format '{{.Id}}' "$1")" || die "cannot inspect the built image $1"
  [[ "$id" =~ $ID_RE ]] || die "the built image $1 has an unexpected id '$id'"
  printf '%s' "$id"
}

do_up() {
  local app="${1:-}" p sha short ref tag dirty="" app_img sink_img access_img have id tagname rc probe_err fix_out f name
  local -a fixtures
  [ "$#" -eq 1 ] || usage
  p="$(app_problem "$app")"
  [ -z "$p" ] || { err "host-test: refused: $p"; exit 1; }
  git -C "$root" ls-files --error-unmatch -- "apps/$app/app.yaml" >/dev/null 2>&1 \
    || { err "host-test: refused: apps/$app/app.yaml is not tracked by git"; exit 1; }
  [ -f "$root/apps/$app/Dockerfile" ] || { err "host-test: refused: apps/$app/Dockerfile is missing"; exit 1; }
  # The tracked body fixtures are checked here, before any ssh or build, so an invalid one never reaches the host.
  fix_out="$("$root/platform/lint/check-call-fixtures.sh" --root "$root" --app "$app" 2>&1)" \
    || { err "host-test: refused: invalid call fixture(s):"; err "$fix_out"; exit 1; }
  fixtures=()
  while IFS= read -r -d '' f; do fixtures+=("$f"); done < <(git -C "$root" ls-files -z -- "apps/$app/testdata/calls")
  sha="$(git -C "$root" rev-parse HEAD)" || die "cannot read the git sha"
  short="$(git -C "$root" rev-parse --short=12 HEAD)" || die "cannot read the git sha"
  # Dirty: a modified tracked file anywhere, or an untracked (not ignored) file inside either build context, which would
  # otherwise ship in an image marked clean.
  if [ -n "$(git -C "$root" status --porcelain --untracked-files=no)" ] \
    || [ -n "$(git -C "$root" ls-files --others --exclude-standard -- "apps/$app" platform/testinstance/sink platform/testinstance/fakeaccess)" ]; then
    dirty="-dirty"
  fi
  ref="$sha$dirty"
  tag="$short$dirty"

  echo "host-test: up $app (ref $ref)"
  do_install

  echo "host-test: building platform-test/$app:$tag, the sink image and the access image ($PLATFORM)"
  docker build --platform "$PLATFORM" -f "$root/apps/$app/Dockerfile" -t "platform-test/$app:$tag" "$root/apps/$app" >&2 \
    || die "the app image build failed"
  docker build --platform "$PLATFORM" -f "$root/platform/testinstance/sink/Dockerfile" -t "platform-test/sink:$tag" "$root/platform/testinstance/sink" >&2 \
    || die "the sink image build failed"
  docker build --platform "$PLATFORM" -f "$root/platform/testinstance/fakeaccess/Dockerfile" -t "platform-test/access:$tag" "$root/platform/testinstance/fakeaccess" >&2 \
    || die "the access image build failed"
  app_img="$(local_id "platform-test/$app:$tag")"
  sink_img="$(local_id "platform-test/sink:$tag")"
  access_img="$(local_id "platform-test/access:$tag")"

  # The probe's rc is 1 when an id is missing (docker still prints the present ones); only ssh's own failure (255) is fatal.
  probe_err="$(mktemp)"
  have="$(remote sudo -n docker image inspect --format "'{{.Id}}'" "$app_img" "$sink_img" "$access_img" 2>"$probe_err")" || {
    rc=$?
    if [ "$rc" -eq 255 ]; then
      cat -- "$probe_err" >&2
      rm -f -- "$probe_err"
      die "ssh to $HOST failed during the image probe"
    fi
  }
  rm -f -- "$probe_err"
  for id in "$app_img" "$sink_img" "$access_img"; do
    if grep -qxF -- "$id" <<<"$have"; then
      echo "host-test: the host already has ${id:0:19}; not shipping it"
      continue
    fi
    if [ "$id" = "$app_img" ]; then tagname="platform-test/$app:$tag"
    elif [ "$id" = "$sink_img" ]; then tagname="platform-test/sink:$tag"
    else tagname="platform-test/access:$tag"; fi
    echo "host-test: shipping $tagname"
    docker save "$tagname" | remote sudo -n docker load >&2 || die "shipping $tagname failed"
  done

  remote sudo -n "$HOST_SCRIPT" up "$app" --image "$app_img" --sink-image "$sink_img" --access-image "$access_img" --ref "$ref" <"$root/apps/$app/app.yaml"

  # The build took minutes: check the fixtures again so an edit made meanwhile is never shipped unchecked.
  "$root/platform/lint/check-call-fixtures.sh" --root "$root" --app "$app" >&2 \
    || { err "host-test: the call fixtures changed during the build and are now invalid; the test instance is still up (run: make host-test HOST=$HOST ARGS=down)"; exit 1; }
  # One put-call per tracked fixture. A failure stops here: the instance stays up (no down), no later fixture is shipped.
  for f in "${fixtures[@]+"${fixtures[@]}"}"; do
    name="$(basename -- "$f" .json)"
    echo "host-test: shipping call fixture $name"
    remote sudo -n "$HOST_SCRIPT" put-call "$app" "$name" <"$root/$f" \
      || { err "host-test: shipping call fixture '$name' failed; the test instance is still up (run: make host-test HOST=$HOST ARGS=down)"; exit 1; }
  done
}

case "$verb" in
  install)
    [ "$#" -eq 0 ] || usage
    do_install
    ;;
  up) do_up "$@" ;;
  down | status | job-run)
    if [ "$verb" = "job-run" ] && [ "$#" -lt 2 ]; then usage; fi
    remote sudo -n "$HOST_SCRIPT" "$verb" "$@"
    ;;
  *) usage ;;
esac
