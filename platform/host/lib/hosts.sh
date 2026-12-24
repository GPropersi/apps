#!/usr/bin/env bash
# lib/hosts.sh: the hosts-file parser, the component table and the shared timeouts/checkout helper of converge.sh and
# drift.sh. Source it; it has no side effects.
#
# hosts.txt holds comment lines (#) and lines `<alias> <component>...`. The alias matches ^[a-z0-9][a-z0-9-]{0,62}$; `all`
# is reserved (it is `make host-drift HOST=all`). The components come from the one table below.

# The component table, in dependency order. Fields (separated by |):
#   component | verify (script + verb, then --host <alias>) | install (script + verb; "-" = check-only) | by-hand make target
# Order dependencies (checked against the installers' preconditions):
#   - access-env before ingress: ingress verify checks the host's access.env, which ingress install never creates.
#   - ingress, backup and jobs before status: status needs ingress.env, the ingress dynamic/ directory and the jobs-status
#     and backup-status directories.
#   - admin needs the ingress route directory, admin-access.env and the access-user init state. The last two are operator
#     prerequisites no converge component supplies: `make host-access-env HOST=<alias>` writes admin-access.env (when
#     ACCESS_ADMIN_AUD has a source) and `make host-access-user HOST=<alias> ARGS="init"` creates the access-user state.
#   - test-instance needs the jobs and data stacks.
# The by-hand make target is the one place a command name for a component lives (test-instance is `make host-test`,
# there is no `host-test-instance` target).
HOSTS_TABLE='deploy-user|install-deploy-user.sh verify|install-deploy-user.sh install|make host-deploy-user HOST=<alias> ARGS="install --pubkey-file PATH"
claude-access|install-claude-access.sh verify|install-claude-access.sh install|make host-claude-access HOST=<alias> ARGS="install --pubkey-file PATH"
access-env|write-access-env.sh --check|-|make host-access-env HOST=<alias>
ingress|install-ingress.sh verify|install-ingress.sh install|make host-ingress HOST=<alias> ARGS="install"
data|install-data.sh verify|install-data.sh install|make host-data HOST=<alias> ARGS="install"
backup|install-backup.sh verify|install-backup.sh install|make host-backup HOST=<alias> ARGS="install"
jobs|install-jobs.sh verify|install-jobs.sh install|make host-jobs HOST=<alias> ARGS="install"
status|install-status.sh verify|install-status.sh install|make host-status HOST=<alias> ARGS="install"
admin|install-admin.sh verify|install-admin.sh install|make host-admin HOST=<alias> ARGS="install"
test-instance|install-test-instance.sh verify|install-test-instance.sh install|make host-test HOST=<alias> ARGS="install"'

# Per-call timeouts, read only here and shared by converge and drift (tests override them, for example
# HOST_VERIFY_TIMEOUT=1).
#   verify 900: above the slowest check, write-access-env.sh --check (its inner timeouts allow about 870 s: five gh calls
#   of 30 s, then three ssh calls of 120 s per file for two files).
#   install 2400: above the roughly 1890 s worst case of the jobs, status and admin installers (1200 s build + 2 x 300 s
#   network + 90 s health).
HOST_VERIFY_TIMEOUT="${HOST_VERIFY_TIMEOUT:-900}"
HOST_INSTALL_TIMEOUT="${HOST_INSTALL_TIMEOUT:-2400}"
HOST_FETCH_TIMEOUT="${HOST_FETCH_TIMEOUT:-60}"

HOSTS_ALIAS_RE='^[a-z0-9][a-z0-9-]{0,62}$'

# hosts_components: the component names, one per line, in table order.
hosts_components() { printf '%s\n' "$HOSTS_TABLE" | cut -d'|' -f1; }

# hosts_field <component> <n>: field n (2 verify, 3 install, 4 make target) of the component's row; empty when unknown.
# awk reads the whole table (a `seen` flag, not `exit`): quitting early can leave printf writing into a closed pipe, which
# bash reports on stderr as "printf: write error: Broken pipe" (it reached a test's captured output once).
hosts_field() {
  printf '%s\n' "$HOSTS_TABLE" | awk -F'|' -v c="$1" -v n="$2" '$1 == c && !seen { print $n; seen = 1 }'
}

# hosts_known <component>: succeeds for a component in the table. No `grep -q`: it quits at the first match, which can
# leave the writer in a closed pipe (and fail the pipeline under pipefail).
hosts_known() { hosts_components | grep -xF -- "$1" > /dev/null; }

# hosts_make_target <component> <alias>: the by-hand make target with the alias substituted.
hosts_make_target() {
  local t
  t="$(hosts_field "$1" 4)"
  printf '%s\n' "${t//<alias>/$2}"
}

# hosts_parse <file>: fills HOSTS_ENTRY (alias -> space-separated components as written). Returns 2 after printing the
# problem on stderr: an unreadable file, a bad or reserved or duplicate alias, or an unknown component.
declare -A HOSTS_ENTRY=()
hosts_parse() {
  local file="$1" line n=0 alias comp rest
  HOSTS_ENTRY=()
  [ -r "$file" ] || { echo "hosts: cannot read $file" >&2; return 2; }
  while IFS= read -r line || [ -n "$line" ]; do
    n=$((n + 1))
    case "$line" in '' | '#'*) continue ;; esac
    [ -n "${line//[[:space:]]/}" ] || continue
    read -r alias rest <<<"$line"
    [[ "$alias" =~ $HOSTS_ALIAS_RE ]] || { echo "hosts: $file line $n: bad alias '$alias'" >&2; return 2; }
    [ "$alias" != "all" ] || { echo "hosts: $file line $n: the alias 'all' is reserved" >&2; return 2; }
    [ -z "${HOSTS_ENTRY[$alias]+x}" ] || { echo "hosts: $file line $n: duplicate alias '$alias'" >&2; return 2; }
    [ -n "$rest" ] || { echo "hosts: $file line $n: alias '$alias' lists no components" >&2; return 2; }
    for comp in $rest; do
      hosts_known "$comp" || { echo "hosts: $file line $n: unknown component '$comp'" >&2; return 2; }
    done
    HOSTS_ENTRY[$alias]="$rest"
  done <"$file"
}

# hosts_for <alias>: the alias's components in table order, one per line (after hosts_parse).
hosts_for() {
  local c
  while IFS= read -r c; do
    case " ${HOSTS_ENTRY[$1]:-} " in *" $c "*) printf '%s\n' "$c" ;; esac
  done < <(hosts_components)
}

# hosts_checkout_state <repo>: prints current | behind | ahead | diverged | fetch-failed | dirty. `current` means HEAD
# equals origin/main (after a timeout-bounded fetch) and nothing is uncommitted under platform/.
hosts_checkout_state() {
  local repo="$1" head remote base
  timeout -k 5 "$HOST_FETCH_TIMEOUT" git -C "$repo" fetch --quiet origin main </dev/null >/dev/null 2>&1 || { echo fetch-failed; return 0; }
  head="$(git -C "$repo" rev-parse HEAD 2>/dev/null)" || { echo fetch-failed; return 0; }
  remote="$(git -C "$repo" rev-parse origin/main 2>/dev/null)" || { echo fetch-failed; return 0; }
  if [ "$head" != "$remote" ]; then
    base="$(git -C "$repo" merge-base HEAD origin/main 2>/dev/null)" || base=""
    if [ "$base" = "$head" ]; then echo behind
    elif [ "$base" = "$remote" ]; then echo ahead
    else echo diverged; fi
    return 0
  fi
  if [ -n "$(git -C "$repo" status --porcelain -- platform 2>/dev/null)" ]; then echo dirty; return 0; fi
  echo current
}
