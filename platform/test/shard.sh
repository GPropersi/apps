#!/usr/bin/env bash
# Test sharding: split a run's files across N CI jobs so each gets a similar share of the work.
#   shard.sh <i>/<n> [--weights FILE]   stdin: `<class> <file>` lines (class docker|heavy|mocked, as run.sh reads them);
#                                       stdout: the files of shard i (1-based), in input order
#   shard.sh --weights-from LOG         stdout: a weights file built from the `-- timings` section of a run.sh output
#   shard.sh --check-weights FILE       exit 0 when FILE is a usable weights file (readable, non-empty, well formed, at least
#                                       one data line, no duplicate path); else exit 2 with `shard.sh: FILE: <reason>` on stderr
#   shard.sh --merge-weights FILE...    stdout: the header line plus the sorted union of the files' data lines; exit 2 on an
#                                       unreadable or invalid file (a header-only one is legal) or a path in two files
#   shard.sh --blend-weights PREV NEW   stdout: a moving-average header plus the sorted blend of two non-header-only weights
#                                       files, per path in tenths: in both -> int((70*prev + 30*new + 50) / 100); only in
#                                       NEW -> new; only in PREV -> dropped; stderr: `blend: blended=N new=M dropped=K`;
#                                       exit 2 on an unreadable or invalid file or a wrong argument count
# Every shard computes the same partition from the same input. Files are first gathered into cache groups: every
# templates/<name>/test_*.sh is one group (their image, web and unit tests build the same docker context, so on one runner
# they share the daemon's layer cache), and platform/access/** is one group (its Go, image and browser tests share the
# host Go build cache); any other file is a group of its own. apps/<name>/ files are not grouped, and are kept on
# different shards: an app's image, Go -race and web tests are among the heaviest files, run.sh starts the heaviest
# first, and together on one 4-CPU runner they starved the app's vitest past its per-test timeout (#291). Placement has
# two phases. Phase 1: the groups holding a docker-class file (by class, not by weight), sorted by their Docker weight
# (the weight of their docker-class files only; heaviest first, then by key), each go to the shard with the least Docker
# weight so far (ties: least total load, then lowest index), so no shard gets a clump of Docker tests. Phase 2: every
# other group, sorted by total weight (heaviest first, then by key), goes to the least-loaded shard (lowest index on a
# tie). An apps/<name>/ file goes only to a shard holding no other file of that app (across both phases), unless every
# shard already does (then the phase's plain choice). With no docker lines phase 1 is empty. A file's weight is
# its seconds in the weights file (default platform/test/weights.txt: `<secs> <file>` lines, `#` comments); a file
# missing there weighs its class default (docker 90, heavy 45, mocked 5), so a new test still lands somewhere sensible.
# Stale weights only unbalance the shards; every file still runs on exactly one shard. In CI the weights come from the
# cache, which holds a moving average of main runs that `weights-save` updates with --blend-weights (one run's timings
# swing too much to use alone); the checked-in platform/test/weights.txt is only the cold-cache fallback, refreshed
# rarely from a full `make test` log:
#   platform/test/shard.sh --weights-from <log> > platform/test/weights.txt
# The one manual step: renaming or deleting a test file means removing its line from weights.txt (test_shard.sh fails on
# a stale path).
# A test path must not contain whitespace (run.sh discovers only test_*.sh under repo paths that never do); a malformed
# input line exits 2 naming it.
# Exit status: 2 on a bad argument, an unreadable or empty weights file or a malformed input line; for --check-weights and
# --merge-weights and --blend-weights, 2 on an invalid weights file, a duplicate path inside one input (blend, merge) or in
# more than one merge input; --blend-weights also exits 2 on a weight over 2000000000 tenths.
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
usage() { echo "usage: shard.sh <i>/<n> [--weights FILE] | --weights-from LOG | --check-weights FILE | --merge-weights FILE... | --blend-weights PREV NEW" >&2; exit 2; }

header="# Seconds per file from a full run's log (or a CI main run's 4 shard logs merged; 4-CPU runners slow heavy files)."
blend_header="# Seconds per file: moving average of CI main runs (30% newest run, 70% previous)."

# weights_problem <file> <allow-header-only 0|1>: prints the reason the file is not a usable weights file (nothing when it
# is usable) and returns 1 when there is one. Same line rule as the partition below, plus no duplicate path.
weights_problem() {
  local reason
  [ -r "$1" ] && [ ! -d "$1" ] || { echo "cannot read"; return 1; }
  [ -s "$1" ] || { echo "is empty"; return 1; }
  reason="$(awk -v allow="$2" '
    /^[[:space:]]*(#|$)/ { next }
    NF != 2 || $1 !~ /^[0-9]+(\.[0-9])?$/ { print "malformed weights line " FNR; bad = 1; exit }
    $2 in seen { print "duplicate path " $2; bad = 1; exit }
    { seen[$2] = 1; n++ }
    END { if (!bad && !n && !allow) print "no weight lines" }' "$1")"
  [ -z "$reason" ] || { echo "$reason"; return 1; }
}

if [ "${1:-}" = "--check-weights" ]; then
  [ "$#" -eq 2 ] || usage
  if reason="$(weights_problem "$2" 0)"; then exit 0; fi
  echo "shard.sh: $2: $reason" >&2
  exit 2
fi

if [ "${1:-}" = "--merge-weights" ]; then
  [ "$#" -ge 2 ] || usage
  shift
  for f in "$@"; do
    if ! reason="$(weights_problem "$f" 1)"; then
      echo "shard.sh: $f: $reason" >&2
      exit 2
    fi
  done
  lines="$(awk '/^[[:space:]]*(#|$)/ { next } { print $1, $2 }' "$@")"
  dup="$(awk 'NF && $2 in seen { print $2; exit } { seen[$2] = 1 }' <<< "$lines")"
  [ -z "$dup" ] || { echo "shard.sh: path $dup appears in more than one input" >&2; exit 2; }
  echo "$header"
  [ -z "$lines" ] || LC_ALL=C sort -k2,2 <<< "$lines"
  exit 0
fi

if [ "${1:-}" = "--blend-weights" ]; then
  [ "$#" -eq 3 ] || usage
  for f in "$2" "$3"; do
    if ! reason="$(weights_problem "$f" 0)"; then
      echo "shard.sh: $f: $reason" >&2
      exit 2
    fi
  done
  # A relative operand gets ./ so awk never reads `x=1` as an assignment or `-` as stdin.
  prev_file="$2"; new_file="$3"
  case "$prev_file" in /* | ./*) ;; *) prev_file="./$prev_file" ;; esac
  case "$new_file" in /* | ./*) ;; *) new_file="./$new_file" ;; esac
  # Integer tenths throughout (same rounding as the partition), so every awk prints the same bytes. The blend is captured
  # first so a failed awk exits 2 before any header is printed.
  blended_lines="$(awk -v pname="$2" -v nname="$3" '
    /^[[:space:]]*(#|$)/ { next }
    $1 * 10 > 2000000000 { printf "shard.sh: %s: weight too large on line %d\n", (FNR == NR ? pname : nname), FNR > "/dev/stderr"; failed = 1; exit 2 }
    FNR == NR { prev[$2] = int($1 * 10 + 0.5); next }
    { n = int($1 * 10 + 0.5); seen[$2] = 1
      if ($2 in prev) { t = int((70 * prev[$2] + 30 * n + 50) / 100); blended++ } else { t = n; added++ }
      printf "%d.%d %s\n", int(t / 10), t % 10, $2 }
    END { if (failed) exit 2
      for (p in prev) if (!(p in seen)) dropped++
      printf "blend: blended=%d new=%d dropped=%d\n", blended, added, dropped > "/dev/stderr" }' "$prev_file" "$new_file" |
    LC_ALL=C sort -k2,2)" || exit 2
  echo "$blend_header"
  echo "$blended_lines"
  exit 0
fi

if [ "${1:-}" = "--weights-from" ]; then
  [ "$#" -eq 2 ] || usage
  [ -r "$2" ] || { echo "shard.sh: cannot read $2" >&2; exit 2; }
  echo "$header"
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
  # less(a, b, ph): shard a is a better pick than shard b in phase ph (strictly; the caller walks shards in index order).
  function less(a, b, ph) {
    if (ph == 1 && dload[a] != dload[b]) return dload[a] < dload[b]
    return load[a] < load[b]
  }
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
    # A group is a Docker group when any of its files has the docker class (the class, never a nonzero weight); its Docker
    # weight counts only its docker-class files.
    if ($1 == "docker") { dk[key] = 1; dw[key] += wt }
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
    # The Docker groups, sorted the same way on (Docker weight desc, key asc), are placed first.
    for (i = 1; i <= ng; i++) if (dk[gkey[i]]) { nd++; dkey[nd] = gkey[i] }
    for (i = 2; i <= nd; i++) {
      k = dkey[i]
      j = i - 1
      while (j >= 1 && (dw[dkey[j]] < dw[k] || (dw[dkey[j]] == dw[k] && dkey[j] > k))) { dkey[j + 1] = dkey[j]; j-- }
      dkey[j + 1] = k
    }
    for (s = 1; s <= total; s++) { load[s] = 0; dload[s] = 0 }
    # Phase 1: each Docker group goes to the shard with the least Docker-class weight so far (ties: least total load, then
    # lowest index). Phase 2: every other group goes to the least total load (lowest index on a tie). load counts all
    # placed weight in both phases. An apps/<name>/ file goes only to a shard holding no other file of that app (has[] is
    # shared by both phases); when every shard holds one, the fallback is the plain choice of the phase.
    for (i = 1; i <= nd + ng; i++) {
      if (i <= nd) { k = dkey[i]; ph = 1 }
      else {
        k = gkey[i - nd]
        ph = 2
      }
      if (ph == 2 && dk[k]) continue
      best = 0
      if (k in app) for (s = 1; s <= total; s++) if (!((app[k], s) in has) && (!best || less(s, best, ph))) best = s
      if (!best) {
        best = 1
        for (s = 2; s <= total; s++) if (less(s, best, ph)) best = s
      }
      load[best] += gw[k]
      if (ph == 1) dload[best] += dw[k]
      on[k] = best
      if (k in app) has[app[k], best] = 1
    }
    for (i = 1; i <= n; i++) if (on[grp[i]] == idx) print file[i]
  }' "$weights" -
