#!/usr/bin/env bash
# Regenerate uv.lock for one Python template or app with the pinned uv, against the pinned interpreter.
# Usage: app-lock.sh <dir>   (templates/<name> or apps/<name>, as printed by app-target-dir.sh)
# The uv and python references are read from the `uv` and `py-base` stage aliases of <dir>/Dockerfile (one pin each).
# The uv image has no interpreter, so a throwaway image is built from those two refs (py-base plus the uv binary) and
# `uv lock --python /usr/local/bin/python3` runs in it with network, as the caller's uid:gid, writing only <dir>/uv.lock.
# UV_PYTHON_DOWNLOADS=never means the lock can never target a different interpreter than the pinned one.
set -euo pipefail

dir="${1:?usage: app-lock.sh <dir>}"
[ -f "$dir/pyproject.toml" ] || { echo "app-lock: no $dir/pyproject.toml" >&2; exit 1; }
[ -f "$dir/Dockerfile" ] || { echo "app-lock: no $dir/Dockerfile" >&2; exit 1; }

alias_ref() { # <alias>: the image of the `FROM <ref> AS <alias>` line
  awk -v a="$1" 'toupper($1) == "FROM" && toupper($3) == "AS" && $4 == a { print $2 }' "$dir/Dockerfile"
}
uv_ref="$(alias_ref uv)"
py_ref="$(alias_ref py-base)"
[[ "$uv_ref" =~ ^ghcr\.io/astral-sh/uv:[0-9.]+@sha256:[0-9a-f]{64}$ ]] || { echo "app-lock: $dir/Dockerfile has no digest-pinned uv stage alias (got '$uv_ref')" >&2; exit 1; }
[[ "$py_ref" =~ ^python:3\.[0-9.]+-[a-z0-9-]+@sha256:[0-9a-f]{64}$ ]] || { echo "app-lock: $dir/Dockerfile has no digest-pinned py-base stage alias (got '$py_ref')" >&2; exit 1; }

iid="$(mktemp)"
trap 'rm -f -- "$iid"' EXIT
printf 'FROM %s AS uv\nFROM %s\nCOPY --from=uv /uv /bin/uv\n' "$uv_ref" "$py_ref" | docker build -q --iidfile "$iid" - > /dev/null
img="$(cat "$iid")"

docker run --rm --user "$(id -u):$(id -g)" --tmpfs /tmp:mode=1777 -e HOME=/tmp -e UV_CACHE_DIR=/tmp/uv-cache \
  -e UV_PYTHON_DOWNLOADS=never -v "$(cd "$dir" && pwd):/src" -w /src "$img" uv lock --python /usr/local/bin/python3
