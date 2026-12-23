#!/usr/bin/env bash
# installer-notice.sh <base> <head>: names the converge command for every host a change affects. It warns and never fails.
#
# It diffs <base>...<head> (three-dot: the merge base, so a PR whose base moved picks up nothing unrelated) and maps each
# changed path to the components whose installer embeds it (the `# BEGIN-PAYLOAD <path>` markers, read at both <base> and
# <head> so a deleted or renamed payload path still maps) or that is the installer file itself. The component table and the
# host list come from platform/host/lib/hosts.sh and platform/host/hosts.txt, resolved from the git toplevel of the current
# directory (not from this script's location). One GitHub notice per host with at least one affected component:
#   ::notice title=Host update needed::After merge run make host-converge HOST=<alias> (changed: <components>)
# Exit code: always 0; an internal error (bad or all-zero SHA, a git call that hangs, no work tree) is a ::warning::.
# NOTICE_GIT_TIMEOUT (seconds, default 60) bounds each git call; tests lower it.
set -uo pipefail

GIT_TIMEOUT="${NOTICE_GIT_TIMEOUT:-60}"

warn() { echo "::warning title=Installer notice::installer-notice: $*"; }

# git_t <args>: git under a timeout (the process the timeout signals is git itself).
git_t() { timeout -k 2 "$GIT_TIMEOUT" git "$@" </dev/null; }

main() {
  local base="${1:-}" head="${2:-}" top
  if [ "$#" -ne 2 ] || [ -z "$base" ] || [ -z "$head" ]; then
    warn "usage: installer-notice.sh <base> <head>"
    return 0
  fi
  case "$base" in *[!0]*) ;; *) warn "the base is all zeros (a new ref), so there is nothing to diff"; return 0 ;; esac

  top="$(git_t rev-parse --show-toplevel 2>/dev/null)" || { warn "not inside a git work tree (or git timed out)"; return 0; }
  [ -r "$top/platform/host/lib/hosts.sh" ] && [ -r "$top/platform/host/hosts.txt" ] \
    || { warn "platform/host/lib/hosts.sh or hosts.txt not found under $top"; return 0; }
  # shellcheck source=../host/lib/hosts.sh disable=SC1091
  . "$top/platform/host/lib/hosts.sh"
  hosts_parse "$top/platform/host/hosts.txt" || { warn "cannot parse platform/host/hosts.txt"; return 0; }

  git_t rev-parse --verify --quiet "${base}^{commit}" >/dev/null 2>&1 || { warn "cannot resolve base '$base'"; return 0; }
  git_t rev-parse --verify --quiet "${head}^{commit}" >/dev/null 2>&1 || { warn "cannot resolve head '$head'"; return 0; }

  local changed
  changed="$(git_t -c core.quotePath=false diff --no-renames --name-only "${base}...${head}" 2>/dev/null)" || { warn "git diff ${base}...${head} failed"; return 0; }
  [ -n "$changed" ] || return 0

  # affected: component -> 1
  local -A affected=()
  local comp script rev path markers content grc
  while IFS= read -r comp; do
    script="$(hosts_field "$comp" 2)"
    script="${script%% *}"
    path="platform/host/$script"
    if grep -qxF -- "$path" <<<"$changed"; then affected[$comp]=1; continue; fi
    for rev in "$base" "$head"; do
      # An installer absent at a rev (a new or deleted file) has no markers there; any other git failure is a warning.
      grc=0
      git_t cat-file -e "${rev}:${path}" >/dev/null 2>&1 || grc=$?
      if [ "$grc" -ne 0 ]; then
        if [ "$grc" -eq 124 ] || [ "$grc" -eq 137 ]; then warn "git timed out reading $path at $rev; no notice printed"; return 0; fi
        continue
      fi
      content="$(git_t show "${rev}:${path}" 2>/dev/null)" || { warn "cannot read $path at $rev; no notice printed"; return 0; }
      markers="$(sed -n 's/^# BEGIN-PAYLOAD //p' <<<"$content" | tr -d '\r' | sed 's/[[:space:]]*$//')"
      if [ -n "$markers" ] && grep -qxFf <(printf '%s\n' "$markers") <<<"$changed"; then
        affected[$comp]=1
        break
      fi
    done
  done < <(hosts_components)

  local alias list
  while IFS= read -r alias; do
    list=""
    while IFS= read -r comp; do
      [ -n "${affected[$comp]+x}" ] && list="${list:+$list, }$comp"
    done < <(hosts_for "$alias")
    [ -n "$list" ] || continue
    echo "::notice title=Host update needed::After merge run make host-converge HOST=$alias (changed: $list)"
  done < <(printf '%s\n' "${!HOSTS_ENTRY[@]}" | sort)
  return 0
}

main "$@" || warn "internal error"
exit 0
