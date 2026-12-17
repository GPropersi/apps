#!/usr/bin/env bash
# Regenerate the lockfile(s) for one Python or Node template or app with the pinned toolchain image.
# Usage: app-lock.sh <dir>   (templates/<name> or apps/<name>, as printed by app-target-dir.sh)
# A dir with pyproject.toml (and no package.json) is a Python project: the uv and python references are read from the `uv`
# and `py-base` stage aliases of <dir>/Dockerfile (one pin each). The uv image has no interpreter, so a throwaway image is
# built from those two refs (py-base plus the uv binary) and `uv lock --python /usr/local/bin/python3` runs in it with
# network, as the caller's uid:gid, writing only <dir>/uv.lock. UV_PYTHON_DOWNLOADS=never means the lock can never target
# a different interpreter than the pinned one.
# A dir with a root package.json (and no pyproject.toml) is a Node project: the image is read from the `node-base` stage
# alias of <dir>/Dockerfile and `npm install --package-lock-only --ignore-scripts --no-audit --no-fund` runs in it, with
# network, as the caller's uid:gid and HOME=/tmp, for the root and, when present, web/. Only package-lock.json files change.
# A dir with both markers (ambiguous) or neither is refused, naming both markers.
set -euo pipefail

dir="${1:?usage: app-lock.sh <dir>}"
has_py=0
has_node=0
[ -f "$dir/pyproject.toml" ] && has_py=1
[ -f "$dir/package.json" ] && has_node=1
if [ "$has_py" -eq 1 ] && [ "$has_node" -eq 1 ]; then
  echo "app-lock: $dir has both pyproject.toml and package.json (ambiguous; keep exactly one)" >&2
  exit 1
fi
if [ "$has_py" -eq 0 ] && [ "$has_node" -eq 0 ]; then
  echo "app-lock: no $dir/pyproject.toml or package.json" >&2
  exit 1
fi
[ -f "$dir/Dockerfile" ] || { echo "app-lock: no $dir/Dockerfile" >&2; exit 1; }

alias_ref() { # <alias>: the image of the `FROM <ref> AS <alias>` line
  awk -v a="$1" 'toupper($1) == "FROM" && toupper($3) == "AS" && $4 == a { print $2 }' "$dir/Dockerfile"
}

if [ "$has_node" -eq 1 ]; then
  node_ref="$(alias_ref node-base)"
  [[ "$node_ref" =~ ^node:[0-9][0-9.]*-[a-z0-9-]+@sha256:[0-9a-f]{64}$ ]] || { echo "app-lock: $dir/Dockerfile has no digest-pinned node-base stage alias (got '$node_ref')" >&2; exit 1; }
  src="$(cd "$dir" && pwd)"
  for sub in "" web; do
    [ -f "$dir/${sub:+$sub/}package.json" ] || continue
    docker run --rm --user "$(id -u):$(id -g)" --tmpfs /tmp:mode=1777 -e HOME=/tmp \
      -v "$src:/src" -w "/src${sub:+/$sub}" "$node_ref" \
      npm install --package-lock-only --ignore-scripts --no-audit --no-fund
  done
  exit 0
fi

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
