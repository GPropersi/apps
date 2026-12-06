#!/usr/bin/env bash
# Resolve and validate the TEMPLATE=<name> | APP=<name> selector shared by the app-sqlc and
# app-templ make targets. Usage: app-target-dir.sh <make-target> <marker-file>
# Reads TEMPLATE and APP from the environment (exactly one must be set), prints
# templates/<name> or apps/<name> on stdout when <marker-file> exists inside it.
# Exit 2 on a bad selector or name (usage on stderr), 1 when the marker file is missing.
set -euo pipefail

target="${1:?usage: app-target-dir.sh <make-target> <marker-file>}"
marker="${2:?usage: app-target-dir.sh <make-target> <marker-file>}"

bad() {
  echo "usage: make ${target} TEMPLATE=<name> | APP=<name> (lowercase letters, digits, hyphens; 2-31 characters, starting with a letter; exactly one)" >&2
  exit 2
}

if [ -n "${TEMPLATE:-}" ] && [ -n "${APP:-}" ]; then bad; fi
if [ -n "${TEMPLATE:-}" ]; then
  name="$TEMPLATE"
  base=templates
else
  name="${APP:-}"
  base=apps
fi
case "$name" in [a-z]*) ;; *) bad ;; esac
case "$name" in *[!a-z0-9-]*) bad ;; esac
{ [ "${#name}" -ge 2 ] && [ "${#name}" -le 31 ]; } || bad
[ -f "$base/$name/$marker" ] || { echo "${target}: no $base/$name/$marker found" >&2; exit 1; }
echo "$base/$name"
