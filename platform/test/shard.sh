#!/usr/bin/env bash
# Test sharding: split a run's files across N CI jobs so each gets a similar share of the work.
#   shard.sh <i>/<n> [--weights FILE]   stdin: `<class> <file>` lines (class docker|heavy|mocked, as run.sh reads them);
#                                       stdout: the files of shard i (1-based), in input order
#   shard.sh --weights-from LOG         stdout: a weights file built from the `-- timings` section of a run.sh output
# Every shard computes the same partition from the same input. Files are first gathered into cache groups: every
# templates/<name>/test_*.sh is one group (their image, web and unit tests build the same docker context, so on one runner
# they share the daemon's layer cache), and platform/access/** is one group (its Go, image and browser tests share the
# host Go build cache); any other file is a group of its own. apps/<name>/ files are not grouped, and are kept on
# different shards: an app's image, Go -race and web tests are among the heaviest files, run.sh starts the heaviest
# first, and together on one 4-CPU runner they starved the app's vitest past its per-test timeout (#291). Groups sorted
# by weight (heaviest first, then by key) are each placed on the least-loaded shard (lowest index on a tie); an
# apps/<name>/ file only on one holding no other file of that app, unless every shard already does. A file's weight is
# its seconds in the weights file (default platform/test/weights.txt: `<secs> <file>` lines, `#` comments); a file
# missing there weighs its class default (docker 90, heavy 45, mocked 5), so a new test still lands somewhere sensible.
# Stale weights only unbalance the shards; every file still runs on exactly one shard. Refresh the file from a full
# `make test` log after the suite shifts:
#   platform/test/shard.sh --weights-from <log> > platform/test/weights.txt
# A test path must not contain whitespace (run.sh discovers only test_*.sh under repo paths that never do); a malformed
# input line exits 2 naming it.
# Exit status: 2 on a bad argument, an unreadable or empty weights file or a malformed input line.
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
usage() { echo "usage: shard.sh <i>/<n> [--weights FILE] | shard.sh --weights-from LOG" >&2; exit 2; }

if [ "${1:-}" = "--weights-from" ]; then
  [ "$#" -eq 2 ] || usage
  [ -r "$2" ] || { echo "shard.sh: cannot read $2" >&2; exit 2; }
  echo "# Seconds per file from a full run's log (or a CI main run's 4 shard logs merged; 4-CPU runners slow heavy files)."
  # The timings section runs from `-- timings` to the next `-- ` line; a CI log prefixes each line, so match anywhere.
  awk '/-- timings \(slowest first\)/ { on = 1; next }
    on && /-- (prewarm|total) / { exit }
    on && match($0, /[0-9]+\.[0-9]s [^ ]+$/) { split(substr($0, RSTART), a, " "); sub(/s$/, "", a[1]); print a[1], a[2] }' "$2" |
    LC_ALL=C sort -k2,2
  exit 0
fi

spec="${1:-}"
[[ "$spec" =~ ^([1-9][0-9]?)/([1-9][0-9]?)$ ]] || usage
idx="${BASH_REMATCH[1]}" total="${BASH_REMATCH[2]}"
[ "$idx" -le "$total" ] || usage
shift
weights="$here/weights.txt"
if [ "$#" -gt 0 ]; then
  [ "$1" = "--weights" ] && [ "$#" -eq 2 ] || usage
  weights="$2"
fi
[ -r "$weights" ] || { echo "shard.sh: cannot read weights file $weights" >&2; exit 2; }
# A zero-byte file would make awk read the input as the weights (FNR == NR below), so refuse it by name.
[ -s "$weights" ] || { echo "shard.sh: weights file $weights is empty" >&2; exit 2; }

# Tenths of a second keep the arithmetic integral. Pass 1 reads the weights, pass 2 the input lines, then the groups are
# sorted heaviest first and placed; the chosen shard's files print in input order.
awk -v idx="$idx" -v total="$total" '
  FNR == NR {
    if ($0 ~ /^[[:space:]]*(#|$)/) next
    if (NF != 2 || $1 !~ /^[0-9]+(\.[0-9])?$/) { print "shard.sh: malformed weights line: " $0 > "/dev/stderr"; bad = 1; exit }
    w[$2] = int($1 * 10 + 0.5)
    next
  }
  {
    if (NF != 2 || $1 !~ /^(docker|heavy|mocked)$/) { print "shard.sh: malformed input line: " $0 > "/dev/stderr"; bad = 1; exit }
    n++
    file[n] = $2
    if ($2 in w) wt = w[$2]
    else wt = ($1 == "docker") ? 900 : ($1 == "heavy") ? 450 : 50
    if (match($2, /^templates\/[^\/]+\//)) key = substr($2, 1, RLENGTH - 1)
    else if ($2 ~ /^platform\/access\//) key = "platform/access"
    else key = $2
    if (match($2, /^apps\/[^\/]+\//)) app[key] = substr($2, 1, RLENGTH - 1)
    grp[n] = key
    if (!(key in gw)) { ng++; gkey[ng] = key; gw[key] = 0 }
    gw[key] += wt
  }
  END {
    if (bad) exit 2
    # Insertion sort of the group keys on (weight desc, key asc): there are about a hundred.
    for (i = 2; i <= ng; i++) {
      k = gkey[i]
      j = i - 1
      while (j >= 1 && (gw[gkey[j]] < gw[k] || (gw[gkey[j]] == gw[k] && gkey[j] > k))) { gkey[j + 1] = gkey[j]; j-- }
      gkey[j + 1] = k
    }
    for (s = 1; s <= total; s++) load[s] = 0
    # An apps/<name>/ file goes to the least-loaded shard holding no other file of that app; when every shard holds one,
    # or for any other group, to the plain least-loaded shard.
    for (i = 1; i <= ng; i++) {
      k = gkey[i]
      best = 0
      if (k in app) for (s = 1; s <= total; s++) if (!((app[k], s) in has) && (!best || load[s] < load[best])) best = s
      if (!best) {
        best = 1
        for (s = 2; s <= total; s++) if (load[s] < load[best]) best = s
      }
      load[best] += gw[k]
      on[k] = best
      if (k in app) has[app[k], best] = 1
    }
    for (i = 1; i <= n; i++) if (on[grp[i]] == idx) print file[i]
  }' "$weights" -
