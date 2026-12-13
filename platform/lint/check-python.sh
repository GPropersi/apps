#!/usr/bin/env bash
# Python pin lint. Usage: check-python.sh [--root <dir>]   (default root: the repository root)
# For every <root>/templates/*/pyproject.toml and <root>/apps/*/pyproject.toml (a directory with no pyproject.toml is
# skipped, so Go apps are untouched):
#   - every dependency and dev-group specifier is `name==version` (extras allowed); ranges, `~=`, `^`, `*`, `<`, `>`
#     and bare names are refused;
#   - requires-python is `==X.Y.Z`;
#   - uv.lock exists beside it and is not git-ignored (so it is committable);
#   - the Dockerfile has `uv` and `py-base` stage aliases pinned with @sha256:;
#   - every template's uv and py-base refs equal templates/fastapi-react's (skipped when that template is absent).
# Every message names the file and the offending line. Exit 1 on any finding, 2 on bad usage.
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../.." && pwd)"
while [ $# -gt 0 ]; do
  case "$1" in
    --root)
      [ $# -ge 2 ] || { echo "usage: check-python.sh [--root <dir>]" >&2; exit 2; }
      root="$(cd "$2" 2> /dev/null && pwd)" || { echo "check-python: no such directory: $2" >&2; exit 2; }
      shift 2
      ;;
    *) echo "usage: check-python.sh [--root <dir>]" >&2; exit 2 ;;
  esac
done

fail=0
checked=0
finding() { echo "FAIL $*"; fail=1; }

in_git=0
if [ "$(git -C "$root" rev-parse --show-toplevel 2> /dev/null)" = "$root" ]; then in_git=1; fi

alias_ref() { # <Dockerfile> <alias>
  awk -v a="$2" 'toupper($1) == "FROM" && toupper($3) == "AS" && $4 == a { print $2 }' "$1"
}

spec_re='^[A-Za-z0-9][A-Za-z0-9._-]*(\[[A-Za-z0-9,._-]+\])?==[0-9][A-Za-z0-9.+!_-]*$'
uv_re='^ghcr\.io/astral-sh/uv:[0-9][0-9.]*@sha256:[0-9a-f]{64}$'
py_re='^python:3\.[0-9][0-9.]*-[a-z0-9-]+@sha256:[0-9a-f]{64}$'

# specs <pyproject>: "<line>\t<specifier>" for each quoted string in [project] dependencies and every [dependency-groups]
# array (a line with `{` is an include-group table, not a specifier).
specs() {
  awk '
    /^\[/ { sect = $0; inarr = 0 }
    {
      line = $0
      if (!inarr) {
        if ((sect == "[project]" && line ~ /^dependencies[ \t]*=[ \t]*\[/) || (sect == "[dependency-groups]" && line ~ /^[A-Za-z0-9_-]+[ \t]*=[ \t]*\[/)) {
          inarr = 1
          sub(/^[^\[]*\[/, "", line)
        } else next
      }
      body = line
      # The array closes at a `]` outside the quoted strings (extras like psycopg[binary] contain one).
      stripped = body
      gsub(/"[^"]*"/, "", stripped)
      closing = (stripped ~ /\]/) ? 1 : 0
      if (body !~ /\{/) {
        while (match(body, /"[^"]*"/)) {
          print NR "\t" substr(body, RSTART + 1, RLENGTH - 2)
          body = substr(body, RSTART + RLENGTH)
        }
      }
      if (closing) inarr = 0
    }' "$1"
}

tpl_uv="" tpl_py=""
ref_dockerfile="$root/templates/fastapi-react/Dockerfile"
if [ -f "$ref_dockerfile" ]; then
  tpl_uv="$(alias_ref "$ref_dockerfile" uv)"
  tpl_py="$(alias_ref "$ref_dockerfile" py-base)"
fi

for pp in "$root"/templates/*/pyproject.toml "$root"/apps/*/pyproject.toml; do
  [ -f "$pp" ] || continue
  d="$(dirname "$pp")"
  rel="${pp#"$root"/}"
  reld="${d#"$root"/}"
  checked=$((checked + 1))

  while IFS=$'\t' read -r n spec; do
    [ -n "$n" ] || continue
    [[ "$spec" =~ $spec_re ]] || finding "$rel:$n: dependency '$spec' is not an exact name==version pin"
  done < <(specs "$pp")

  rp="$(grep -n '^requires-python[[:space:]]*=' "$pp" | head -n 1)"
  if [ -z "$rp" ]; then
    finding "$rel: no requires-python (want requires-python = \"==X.Y.Z\")"
  else
    n="${rp%%:*}"
    val="$(sed -E 's/^[^=]*=[[:space:]]*"([^"]*)".*$/\1/' <<< "${rp#*:}")"
    [[ "$val" =~ ^==[0-9]+\.[0-9]+\.[0-9]+$ ]] || finding "$rel:$n: requires-python '$val' is not an exact ==X.Y.Z"
  fi

  # Tracked means present and not git-ignored (a new, not yet committed lock is the normal state mid-change).
  if [ ! -f "$d/uv.lock" ]; then
    finding "$reld/uv.lock is missing beside $rel (run make app-lock)"
  elif [ "$in_git" = 1 ] && git -C "$root" check-ignore -q -- "$reld/uv.lock"; then
    finding "$reld/uv.lock is git-ignored, it must be tracked beside $rel"
  fi

  df="$d/Dockerfile"
  if [ ! -f "$df" ]; then
    finding "$reld/Dockerfile is missing (needs pinned uv and py-base stage aliases)"
    continue
  fi
  uv="$(alias_ref "$df" uv)"
  py="$(alias_ref "$df" py-base)"
  [[ "$uv" =~ $uv_re ]] || finding "$reld/Dockerfile:$(grep -n -i ' as uv$' "$df" | head -n 1 | cut -d: -f1): stage alias 'uv' is missing or not pinned with @sha256: (got '$uv')"
  [[ "$py" =~ $py_re ]] || finding "$reld/Dockerfile:$(grep -n -i ' as py-base$' "$df" | head -n 1 | cut -d: -f1): stage alias 'py-base' is missing or not pinned with @sha256: (got '$py')"

  case "$reld" in
    templates/*)
      if [ -n "$tpl_uv" ] && [ "$uv" != "$tpl_uv" ]; then finding "$reld/Dockerfile: uv ref '$uv' differs from templates/fastapi-react's '$tpl_uv'"; fi
      if [ -n "$tpl_py" ] && [ "$py" != "$tpl_py" ]; then finding "$reld/Dockerfile: py-base ref '$py' differs from templates/fastapi-react's '$tpl_py'"; fi
      ;;
  esac
done

if [ "$fail" -eq 0 ]; then
  echo "check-python: ok ($checked Python project(s))"
fi
exit "$fail"
