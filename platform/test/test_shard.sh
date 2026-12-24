#!/usr/bin/env bash
# Tests for shard.sh (partition, balance, order, app spread, class defaults, refusals, --weights-from, --check-weights,
# --merge-weights, --blend-weights), the tracked weights.txt (no duplicate or stale paths; CI normally uses the cached
# moving-average weights and this checked-in file is only the cold-cache fallback, refreshed rarely, so renaming or
# deleting a test file means removing its line here) and run.sh's TEST_SHARD knob on a scratch root that holds copies of
# run.sh and shard.sh and fake test files.
# SC1091: sourced by relative path. SC2154: rc and out are set by run_cmd from lib.sh.
# SC2016: a fake file body is single-quoted on purpose.
# shellcheck disable=SC1091,SC2154,SC2016
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=lib.sh
. "$here/lib.sh"

t_init
SH="$here/shard.sh"
W="$T_TMP/weights.txt"

# shard_of <spec> <input-file>: shard.sh's output on that input against $W.
shard_of() { bash "$SH" "$1" --weights "$W" < "$2"; }

# --- partition and balance --------------------------------------------------------------------------------------------
printf '# a comment\n\n50.0 a\n40.0 b\n30.0 c\n30.0 d\n20.0 e\n10.0 f\n' > "$W"
printf 'mocked a\nmocked b\nmocked c\nmocked d\nmocked e\nmocked f\n' > "$T_TMP/in6"

# Heaviest first onto the least-loaded shard: a(50)->1, b(40)->2, c(30)->2 (70), d(30)->1 (80), e(20)->2 (90), f(10)->1.
expect_eq "2 shards: shard 1" "$(shard_of 1/2 "$T_TMP/in6" | tr '\n' ' ')" "a d f "
expect_eq "2 shards: shard 2" "$(shard_of 2/2 "$T_TMP/in6" | tr '\n' ' ')" "b c e "
expect_eq "1 shard keeps every file in input order" "$(shard_of 1/1 "$T_TMP/in6" | tr '\n' ' ')" "a b c d e f "

for n in 1 2 3 4 5 7; do
  all=""
  for i in $(seq 1 "$n"); do all="$all$(shard_of "$i/$n" "$T_TMP/in6")"$'\n'; done
  expect_eq "$n shards: every file on exactly one shard" "$(grep -v '^$' <<< "$all" | LC_ALL=C sort | tr '\n' ' ')" "a b c d e f "
done
expect_eq "more shards than files: the spare shard is empty" "$(shard_of 7/7 "$T_TMP/in6")" ""

# Output follows the input order, not the weight order.
printf 'mocked f\nmocked a\nmocked e\nmocked d\n' > "$T_TMP/in_rev"
expect_eq "shard output keeps the input order" "$(shard_of 1/2 "$T_TMP/in_rev" | tr '\n' ' ')" "f a "

# Equal weights break ties by path, so the partition does not depend on the input order.
printf '1.0 x\n1.0 y\n1.0 z\n1.0 w\n' > "$W"
printf 'mocked x\nmocked y\nmocked z\nmocked w\n' > "$T_TMP/in_tie1"
printf 'mocked z\nmocked w\nmocked y\nmocked x\n' > "$T_TMP/in_tie2"
expect_eq "ties: same partition whatever the input order" \
  "$(shard_of 1/2 "$T_TMP/in_tie1" | LC_ALL=C sort | tr '\n' ' ')" "$(shard_of 1/2 "$T_TMP/in_tie2" | LC_ALL=C sort | tr '\n' ' ')"

# Cache groups pack whole: templates/<name>/ and platform/access/ files stay on one shard; apps/<name>/ and other platform
# files split per file. Groups: templates/t1 60, apps/a1/test_a 40, platform/access 30, platform/h/test_1 25,
# platform/h/test_2 20, apps/a1/test_b 5.
printf '50.0 templates/t1/test_a.sh\n10.0 templates/t1/test_b.sh\n40.0 apps/a1/test_a.sh\n5.0 apps/a1/test_b.sh\n' > "$W"
printf '15.0 platform/access/test_a.sh\n15.0 platform/access/sub/test_b.sh\n' >> "$W"
printf '25.0 platform/h/test_1.sh\n20.0 platform/h/test_2.sh\n' >> "$W"
awk '!/^#/ { print "mocked", $2 }' "$W" > "$T_TMP/in_grp"
# t1(60)->1, a1/test_a(40)->2, access(30)->2 (70), h1(25)->1 (85), h2(20)->2 (90), a1/test_b(5)->1 (90): the app's two
# files land on different shards.
expect_eq "groups: shard 1" "$(shard_of 1/2 "$T_TMP/in_grp" | tr '\n' ' ')" \
  "templates/t1/test_a.sh templates/t1/test_b.sh apps/a1/test_b.sh platform/h/test_1.sh "
expect_eq "groups: shard 2" "$(shard_of 2/2 "$T_TMP/in_grp" | tr '\n' ' ')" \
  "apps/a1/test_a.sh platform/access/test_a.sh platform/access/sub/test_b.sh platform/h/test_2.sh "

# An app's files keep apart: q(100)->1, a1/test_x(50)->2, r(40)->2 (90); a1/test_y(30) would go to the lighter shard 2
# beside test_x, so it takes shard 1 (130).
printf '100.0 p/test_q.sh\n50.0 apps/a1/test_x.sh\n40.0 p/test_r.sh\n30.0 apps/a1/test_y.sh\n' > "$W"
awk '!/^#/ { print "mocked", $2 }' "$W" > "$T_TMP/in_app"
expect_eq "app apart: shard 1" "$(shard_of 1/2 "$T_TMP/in_app" | tr '\n' ' ')" "p/test_q.sh apps/a1/test_y.sh "
expect_eq "app apart: shard 2" "$(shard_of 2/2 "$T_TMP/in_app" | tr '\n' ' ')" "apps/a1/test_x.sh p/test_r.sh "

# More app files than shards: a(30)->1, b(20)->2, then every shard holds an a1 file, so c(10) falls back to the
# least-loaded shard 2 (20 < 30).
printf '30.0 apps/a1/test_a.sh\n20.0 apps/a1/test_b.sh\n10.0 apps/a1/test_c.sh\n' > "$W"
awk '!/^#/ { print "mocked", $2 }' "$W" > "$T_TMP/in_app3"
expect_eq "app fallback: shard 1" "$(shard_of 1/2 "$T_TMP/in_app3" | tr '\n' ' ')" "apps/a1/test_a.sh "
expect_eq "app fallback: shard 2" "$(shard_of 2/2 "$T_TMP/in_app3" | tr '\n' ' ')" "apps/a1/test_b.sh apps/a1/test_c.sh "
expect_eq "app fallback: every file on exactly one shard" \
  "$({ shard_of 1/2 "$T_TMP/in_app3"; shard_of 2/2 "$T_TMP/in_app3"; } | LC_ALL=C sort | tr '\n' ' ')" \
  "apps/a1/test_a.sh apps/a1/test_b.sh apps/a1/test_c.sh "

# --- docker spread: Docker groups are placed first, balanced by Docker-class weight ------------------------------------
# part_stats <n> <input> (weights in $W): prints "<docker spread> <docker bound> <total spread> <total guard>" in tenths.
# Docker bound: largest group Docker weight plus the sum of the up to n-1 largest Docker file weights of one apps/<name>/
# app (anti-affinity can push several same-app Docker files off the least-Docker-loaded shard). Total guard: the largest
# single group's total weight. Groups follow shard.sh's keys (templates/<name>, platform/access, else the file).
part_stats() {
  local i
  : > "$T_TMP/ps_all"
  for i in $(seq 1 "$1"); do bash "$SH" "$i/$1" --weights "${PSW:-$W}" < "$2" | sed "s/^/$i /" >> "$T_TMP/ps_all"; done
  awk -v n="$1" '
    FNR == 1 { fi++ }
    fi == 1 { if ($0 ~ /^[[:space:]]*(#|$)/) next; w[$2] = int($1 * 10 + 0.5); next }
    fi == 2 {
      wt = ($2 in w) ? w[$2] : ($1 == "docker") ? 900 : ($1 == "heavy") ? 450 : 50
      cls[$2] = $1; fw[$2] = wt
      if (match($2, /^templates\/[^\/]+\//)) key = substr($2, 1, RLENGTH - 1)
      else if ($2 ~ /^platform\/access\//) key = "platform/access"
      else key = $2
      gw[key] += wt
      if ($1 == "docker") {
        gd[key] += wt
        if (match($2, /^apps\/[^\/]+\//)) { a = substr($2, 1, RLENGTH - 1); c[a]++; ad[a, c[a]] = wt }
      }
      next
    }
    { sh[$1] += fw[$2]; if (cls[$2] == "docker") sd[$1] += fw[$2] }
    END {
      for (k in gw) { if (gw[k] > mt) mt = gw[k]; if (gd[k] > md) md = gd[k] }
      for (a in c) {
        for (j = 1; j <= c[a]; j++) used[a, j] = 0
        sum = 0
        for (r = 1; r < n && r <= c[a]; r++) {
          b = 0
          for (j = 1; j <= c[a]; j++) if (!used[a, j] && (!b || ad[a, j] > ad[a, b])) b = j
          used[a, b] = 1; sum += ad[a, b]
        }
        if (sum > best) best = sum
      }
      for (s = 1; s <= n; s++) {
        if (s == 1 || sh[s] > xt) xt = sh[s]
        if (s == 1 || sh[s] < nt) nt = sh[s]
        if (s == 1 || sd[s] > xd) xd = sd[s]
        if (s == 1 || sd[s] < nd) nd = sd[s]
      }
      print xd - nd, md + best, xt - nt, mt
    }' "${PSW:-$W}" "$2" "$T_TMP/ps_all"
}
# bounds_hold <label> <n> <input>: the Docker bound and the total guard both hold.
bounds_hold() {
  local st
  st="$(part_stats "$2" "$3")"
  expect_eq "$1: Docker spread within the Docker bound ($st)" "$(awk -v s="$st" 'BEGIN { split(s, a, " "); print (a[1] <= a[2]) ? "ok" : "over" }')" "ok"
  expect_eq "$1: total spread within the total guard ($st)" "$(awk -v s="$st" 'BEGIN { split(s, a, " "); print (a[3] <= a[4]) ? "ok" : "over" }')" "ok"
}

# (a) 2 shards. Old LPT (total weight only): m1(100)->1, d1(60)->2, d2(50)->2 (110), d3(40)->1 (140), d4(30)->2 (140),
# d5(20)->1 (160): shard 1 m1 d3 d5, shard 2 d1 d2 d4, Docker spread 140-60 = 80 > bound 60.
# New: Docker first by Docker weight: d1(60)->1, d2(50)->2, d3(40)->2 (90), d4(30)->1 (90), d5(20)->1 (110); then m1(100)
# onto the lighter shard 2 (90): shard 1 d1 d4 d5, shard 2 m1 d2 d3; Docker spread 20, total spread 80 <= guard 100.
printf '100.0 m1\n60.0 d1\n50.0 d2\n40.0 d3\n30.0 d4\n20.0 d5\n' > "$W"
printf 'mocked m1\ndocker d1\ndocker d2\ndocker d3\ndocker d4\ndocker d5\n' > "$T_TMP/in_dk"
expect_eq "docker spread (a): shard 1" "$(shard_of 1/2 "$T_TMP/in_dk" | tr '\n' ' ')" "d1 d4 d5 "
expect_eq "docker spread (a): shard 2" "$(shard_of 2/2 "$T_TMP/in_dk" | tr '\n' ' ')" "m1 d2 d3 "
bounds_hold "docker spread (a)" 2 "$T_TMP/in_dk"

# (b) guard (not red-first): heavy and mocked files only keep today's partition (the "2 shards" case above: a d f | b c e).
printf '50.0 a\n40.0 b\n30.0 c\n30.0 d\n20.0 e\n10.0 f\n' > "$W"
printf 'heavy a\nmocked b\nheavy c\nmocked d\nheavy e\nmocked f\n' > "$T_TMP/in_hm"
expect_eq "docker spread (b) guard: heavy+mocked shard 1" "$(shard_of 1/2 "$T_TMP/in_hm" | tr '\n' ' ')" "a d f "
expect_eq "docker spread (b) guard: heavy+mocked shard 2" "$(shard_of 2/2 "$T_TMP/in_hm" | tr '\n' ' ')" "b c e "

# (c) guard: mixed classes give the same partition whatever the input order.
printf '100.0 m1\n60.0 d1\n50.0 d2\n40.0 d3\n30.0 d4\n20.0 d5\n' > "$W"
printf 'docker d5\ndocker d4\ndocker d3\ndocker d2\ndocker d1\nmocked m1\n' > "$T_TMP/in_dk_rev"
expect_eq "docker spread (c) guard: reversed input, shard 1" "$(shard_of 1/2 "$T_TMP/in_dk_rev" | LC_ALL=C sort | tr '\n' ' ')" "d1 d4 d5 "

# (d) guard: every file on exactly one shard with docker lines present.
for n in 1 2 3 4 5 7; do
  all=""
  for i in $(seq 1 "$n"); do all="$all$(shard_of "$i/$n" "$T_TMP/in_dk")"$'\n'; done
  expect_eq "docker spread (d) guard: $n shards, every file on exactly one shard" \
    "$(grep -v '^$' <<< "$all" | LC_ALL=C sort | tr '\n' ' ')" "d1 d2 d3 d4 d5 m1 "
done

# (d2) fewer Docker groups than shards (7 shards, 5 Docker groups): phase 1 puts d1..d5 on shards 1..5; phase 2 puts m1
# on the first empty shard (6); shard 7 stays empty.
printf '100.0 m1\n60.0 d1\n50.0 d2\n40.0 d3\n30.0 d4\n20.0 d5\n' > "$W"
for i in 1 2 3 4 5 6 7; do
  expect_eq "docker spread (d2): 7 shards, shard $i" "$(shard_of "$i/7" "$T_TMP/in_dk" | tr '\n' ' ')" "$(case $i in 1) echo "d1 ";; 2) echo "d2 ";; 3) echo "d3 ";; 4) echo "d4 ";; 5) echo "d5 ";; 6) echo "m1 ";; *) echo "";; esac)"
done

# (e) a templates/<name> group mixing heavy and docker files is placed whole, driven by its Docker weight (30), not its
# total (130). Old: t1(130)->1, m(60)->2, x1(50)->2: shard 1 = t1 files, shard 2 = x1 m. New: phase 1 x1(50)->1, t1(30)->2;
# phase 2 m(60)->1 (50 < 130): shard 1 = x1 m, shard 2 = t1 files.
printf '30.0 templates/t1/test_d.sh\n100.0 templates/t1/test_h.sh\n50.0 x1\n60.0 m\n' > "$W"
printf 'docker templates/t1/test_d.sh\nheavy templates/t1/test_h.sh\ndocker x1\nmocked m\n' > "$T_TMP/in_mix"
expect_eq "docker spread (e): mixed template group, shard 1" "$(shard_of 1/2 "$T_TMP/in_mix" | tr '\n' ' ')" "x1 m "
expect_eq "docker spread (e): mixed template group, shard 2" "$(shard_of 2/2 "$T_TMP/in_mix" | tr '\n' ' ')" \
  "templates/t1/test_d.sh templates/t1/test_h.sh "

# (f1) has[] carries across phases (3 shards): phase 1 a(40)->1, p1(35)->2, b(30) avoids shard 1 and takes 3 (dload 0);
# the same-app mocked c(20) then avoids shards 1 and 3 and takes 2 even though 3 is lighter. Guard against today's
# shard.sh (it also keeps the app apart); a variant resetting has[] between phases puts c on shard 3.
printf '40.0 apps/a1/test_a.sh\n30.0 apps/a1/test_b.sh\n20.0 apps/a1/test_c.sh\n35.0 p1\n' > "$W"
printf 'docker apps/a1/test_a.sh\ndocker apps/a1/test_b.sh\nmocked apps/a1/test_c.sh\ndocker p1\n' > "$T_TMP/in_has"
expect_eq "docker spread (f1): a1 test_a alone on shard 1" "$(shard_of 1/3 "$T_TMP/in_has" | tr '\n' ' ')" "apps/a1/test_a.sh "
expect_eq "docker spread (f1): mocked same-app file avoids phase 1 shards" "$(shard_of 2/3 "$T_TMP/in_has" | tr '\n' ' ')" \
  "apps/a1/test_c.sh p1 "
expect_eq "docker spread (f1): a1 test_b on shard 3" "$(shard_of 3/3 "$T_TMP/in_has" | tr '\n' ' ')" "apps/a1/test_b.sh "
bounds_hold "docker spread (f1)" 3 "$T_TMP/in_has"

# (f2) phase 1 fallback when anti-affinity excludes every shard (2 shards, 3 same-app Docker files). Order by Docker
# weight: a(50)->1 (dload 50, load 50), b(40)->2 (40, 40), t2(5, a mixed template with 200 heavy)->2 (45, 245: least
# dload), then c(3): every shard holds a1, so the fallback picks the least dload (shard 2, 45 < 50), where a pick by load
# would take shard 1 (50 < 245). Shard 1: a; shard 2: b c t2 files.
printf '50.0 apps/a1/test_a.sh\n40.0 apps/a1/test_b.sh\n3.0 apps/a1/test_c.sh\n5.0 templates/t2/test_d.sh\n200.0 templates/t2/test_h.sh\n' > "$W"
printf 'docker apps/a1/test_a.sh\ndocker apps/a1/test_b.sh\ndocker apps/a1/test_c.sh\ndocker templates/t2/test_d.sh\nheavy templates/t2/test_h.sh\n' > "$T_TMP/in_fb"
expect_eq "docker spread (f2): fallback by dload, shard 1" "$(shard_of 1/2 "$T_TMP/in_fb" | tr '\n' ' ')" "apps/a1/test_a.sh "
expect_eq "docker spread (f2): fallback by dload, shard 2" "$(shard_of 2/2 "$T_TMP/in_fb" | tr '\n' ' ')" \
  "apps/a1/test_b.sh apps/a1/test_c.sh templates/t2/test_d.sh templates/t2/test_h.sh "
# The (dload, load, index) tie-break on dload ties is a guard-only case: no fixture here makes dropping the load tie-break fail.
# Accepted gap: a dload tie with unequal load needs a zero-Docker-weight group placed before the tie, which is contrived.

# (g) a Docker group whose docker file weighs 0.0 is still phase 1 (membership follows the class, not the weight).
# 2 shards. New: d1(50)->1, d2(30)->2, z(0)->2 (least dload 30); phase 2 m(100)->2 (load 30 < 50): shard 1 d1; shard 2
# d2 z m. Old: m(100)->1, d1(50)->2, d2(30)->2, z->2: shard 1 m. Variant with z in phase 2: m->2, z->1 (50 < 130).
printf '50.0 d1\n30.0 d2\n0.0 z\n100.0 m\n' > "$W"
printf 'docker d1\ndocker d2\ndocker z\nmocked m\n' > "$T_TMP/in_zero"
expect_eq "docker spread (g): zero-weight docker file, shard 1" "$(shard_of 1/2 "$T_TMP/in_zero" | tr '\n' ' ')" "d1 "
expect_eq "docker spread (g): zero-weight docker file, shard 2" "$(shard_of 2/2 "$T_TMP/in_zero" | tr '\n' ' ')" "d2 z m "

# (g2) a docker file missing from the weights file weighs the class default 90, which orders it before a listed 30.0 one:
# d2(90, default)->1, d1(30)->2. With a default of 0 or a skipped lookup, d1 would go first and land on shard 1.
printf '30.0 d1\n' > "$W"
printf 'docker d1\ndocker d2\n' > "$T_TMP/in_unl"
expect_eq "docker spread (g2): unlisted docker file takes the default weight, shard 1" "$(shard_of 1/2 "$T_TMP/in_unl" | tr '\n' ' ')" "d2 "
expect_eq "docker spread (g2): unlisted docker file takes the default weight, shard 2" "$(shard_of 2/2 "$T_TMP/in_unl" | tr '\n' ' ')" "d1 "

# A file missing from the weights weighs its class default (docker 90 > heavy 45 > mocked 5).
printf '# none\n' > "$W"
printf 'mocked m1\nmocked m2\ndocker d1\nheavy h1\n' > "$T_TMP/in_cls"
# d1(90)->1, h1(45)->2, m1(5)->2, m2(5)->2.
expect_eq "class defaults: the docker file alone" "$(shard_of 1/2 "$T_TMP/in_cls" | tr '\n' ' ')" "d1 "
expect_eq "class defaults: the rest" "$(shard_of 2/2 "$T_TMP/in_cls" | tr '\n' ' ')" "m1 m2 h1 "

# --- refusals ---------------------------------------------------------------------------------------------------------
for spec in "" 0/2 3/2 1/0 a/b 1 1/2/3 100/100; do
  run_cmd bash "$SH" "$spec" --weights "$W" < "$T_TMP/in_cls"
  expect_rc "bad spec '$spec' exits 2" 2
done
printf 'docker\n' > "$T_TMP/in_bad"
run_cmd bash "$SH" 1/2 --weights "$W" < "$T_TMP/in_bad"
expect_rc "a malformed input line exits 2" 2
expect_out_has "a malformed input line is named" "malformed input line"
printf 'fuzzy x\n' > "$T_TMP/in_badcls"
run_cmd bash "$SH" 1/2 --weights "$W" < "$T_TMP/in_badcls"
expect_rc "an unknown class exits 2" 2
printf 'ten x\n' > "$T_TMP/w_bad"
run_cmd bash "$SH" 1/2 --weights "$T_TMP/w_bad" < "$T_TMP/in_cls"
expect_rc "a malformed weights line exits 2" 2
expect_out_has "a malformed weights line is named" "malformed weights line"
run_cmd bash "$SH" 1/2 --weights "$T_TMP/nope" < "$T_TMP/in_cls"
expect_rc "a missing weights file exits 2" 2
: > "$T_TMP/w_empty"
run_cmd bash "$SH" 1/2 --weights "$T_TMP/w_empty" < "$T_TMP/in_cls"
expect_rc "an empty weights file exits 2" 2
expect_out_has "an empty weights file is named" "is empty"
run_cmd bash "$SH" 1/2 --weights < "$T_TMP/in_cls"
expect_rc "--weights without a file exits 2" 2
printf '0.05 x\n' > "$T_TMP/w_2dec"
run_cmd bash "$SH" 1/2 --weights "$T_TMP/w_2dec" < "$T_TMP/in_cls"
expect_rc "a weight with two decimals exits 2" 2

# Boundaries: the largest spec is valid, and one file lands on shard 1 whatever n is.
printf 'mocked solo\n' > "$T_TMP/in_solo"
printf '0.1 solo\n' > "$W"
expect_eq "99 shards: the file is on shard 1" "$(shard_of 1/99 "$T_TMP/in_solo")" "solo"
run_cmd bash "$SH" 99/99 --weights "$W" < "$T_TMP/in_solo"
expect_rc "99/99 is a valid spec" 0
expect_eq "99/99 holds no file here" "$out" ""

# --- --weights-from ---------------------------------------------------------------------------------------------------
cat > "$T_TMP/ci.log" <<'EOF'
ci	Test	2026-01-01T00:00:00.0Z == platform/a/test_x.sh ok 12.5s
ci	Test	2026-01-01T00:00:00.1Z -- timings (slowest first)
ci	Test	2026-01-01T00:00:00.2Z 12.5s platform/a/test_x.sh
ci	Test	2026-01-01T00:00:00.3Z 0.1s apps/foo/test_y.sh
ci	Test	2026-01-01T00:00:00.4Z -- prewarm 3.0s (images go)
ci	Test	2026-01-01T00:00:00.5Z 9.9s not/a/timing.sh
EOF
run_cmd bash "$SH" --weights-from "$T_TMP/ci.log"
expect_rc "--weights-from exits 0" 0
expect_eq "--weights-from: the timings only, sorted by path" "$(grep -v '^#' <<< "$out" | tr '\n' ' ')" \
  "0.1 apps/foo/test_y.sh 12.5 platform/a/test_x.sh "
grep -v '^#' <<< "$out" > "$T_TMP/w_from"
printf 'mocked platform/a/test_x.sh\nmocked apps/foo/test_y.sh\n' > "$T_TMP/in_from"
run_cmd bash "$SH" 1/1 --weights "$T_TMP/w_from" < "$T_TMP/in_from"
expect_rc "a --weights-from file is readable by shard.sh" 0
run_cmd bash "$SH" --weights-from "$T_TMP/nope.log"
expect_rc "--weights-from with a missing log exits 2" 2
run_cmd bash "$SH" --weights-from
expect_rc "--weights-from with no argument exits 2" 2
printf 'ci\tTest\t12.5s platform/a/test_x.sh\n' > "$T_TMP/notimings.log"
run_cmd bash "$SH" --weights-from "$T_TMP/notimings.log"
expect_rc "--weights-from on a log without timings exits 0" 0
expect_eq "--weights-from on a log without timings prints only the header" "$(grep -vc '^#' <<< "$out")" "0"
printf -- '-- timings (slowest first)\n2.0s a/test_1.sh\n-- total 2.0s wall, 1 files, 0 failed\n9.9s b/test_2.sh\n' > "$T_TMP/total.log"
run_cmd bash "$SH" --weights-from "$T_TMP/total.log"
expect_eq "--weights-from stops at the -- total line" "$(grep -v '^#' <<< "$out" | tr '\n' ' ')" "2.0 a/test_1.sh "

# --- --check-weights --------------------------------------------------------------------------------------------------
HDR="$(bash "$SH" --weights-from "$T_TMP/notimings.log")"
expect_eq "the weights header text is pinned" "$HDR" \
  "# Seconds per file from a full run's log (or a CI main run's 4 shard logs merged; 4-CPU runners slow heavy files)."
printf '1.0 a\n' > "$T_TMP/mw_one"
printf 'not a weight\n' > "$T_TMP/mw_bad"
printf '2.0 dup\n3.0 dup\n' > "$T_TMP/mw_dupin"
: > "$T_TMP/mw_zero"
mkdir -p "$T_TMP/mw_dir"
printf '# c\n\n1.5 a\n2.0 b\n' > "$T_TMP/cw_ok"
run_cmd bash "$SH" --check-weights "$T_TMP/cw_ok"
expect_rc "check-weights: a valid file exits 0" 0
run_cmd bash "$SH" --check-weights "$T_TMP/nope"
expect_rc "check-weights: a missing file exits 2" 2
expect_out_has "check-weights: a missing file is named" "cannot read"
run_cmd bash "$SH" --check-weights "$T_TMP/w_empty"
expect_rc "check-weights: an empty file exits 2" 2
expect_out_has "check-weights: an empty file is named" "is empty"
printf '%s\n' "$HDR" > "$T_TMP/cw_hdr"
run_cmd bash "$SH" --check-weights "$T_TMP/cw_hdr"
expect_rc "check-weights: a header-only file exits 2" 2
expect_out_has "check-weights: a header-only file is named" "no weight lines"
run_cmd bash "$SH" --check-weights "$T_TMP/w_2dec"
expect_rc "check-weights: two decimals exits 2" 2
expect_out_has "check-weights: two decimals is named" "malformed weights line 1"
printf '1.0 a\n1.0 b c\n' > "$T_TMP/cw_3f"
run_cmd bash "$SH" --check-weights "$T_TMP/cw_3f"
expect_rc "check-weights: three fields exits 2" 2
expect_out_has "check-weights: three fields names the line" "malformed weights line 2"
printf '1.0 a\n2.0 a\n' > "$T_TMP/cw_dup"
run_cmd bash "$SH" --check-weights "$T_TMP/cw_dup"
expect_rc "check-weights: a duplicate path exits 2" 2
expect_out_has "check-weights: a duplicate path is named" "duplicate path a"
run_cmd bash "$SH" --check-weights
expect_rc "check-weights: no argument exits 2" 2
run_cmd bash "$SH" --check-weights "$here/weights.txt"
expect_rc "check-weights: the tracked weights.txt passes" 0

# --- --merge-weights --------------------------------------------------------------------------------------------------
printf '%s\n3.0 p/b\n1.0 p/d\n' "$HDR" > "$T_TMP/mw1"
printf '%s\n2.0 p/a\n4.5 p/c\n' "$HDR" > "$T_TMP/mw2"
run_cmd bash "$SH" --merge-weights "$T_TMP/mw1" "$T_TMP/mw2"
expect_rc "merge-weights: disjoint parts exit 0" 0
expect_eq "merge-weights: sorted union under one header" "$(tr '\n' '|' <<< "$out")" "$HDR|2.0 p/a|3.0 p/b|4.5 p/c|1.0 p/d|"
expect_eq "merge-weights: equals a hand merge" "$(grep -vh '^#' "$T_TMP/mw1" "$T_TMP/mw2" | LC_ALL=C sort -k2,2 -u | md5sum)" \
  "$(grep -v '^#' <<< "$out" | md5sum)"
printf '%s\n' "$out" > "$T_TMP/mw_out"
run_cmd bash "$SH" --check-weights "$T_TMP/mw_out"
expect_rc "merge-weights: the output passes check-weights" 0
printf 'mocked p/a\nmocked p/b\nmocked p/c\nmocked p/d\n' > "$T_TMP/in_mw"
# c(4.5)->1, b(3.0)->2, a(2.0)->2 (5.0), d(1.0)->1 (5.5)
expect_eq "merge-weights: the output drives the partition" \
  "$(bash "$SH" 1/2 --weights "$T_TMP/mw_out" < "$T_TMP/in_mw" | tr '\n' ' ')|$(bash "$SH" 2/2 --weights "$T_TMP/mw_out" < "$T_TMP/in_mw" | tr '\n' ' ')" \
  "p/c p/d |p/a p/b "
run_cmd bash "$SH" --merge-weights "$T_TMP/mw1" "$T_TMP/cw_hdr"
expect_rc "merge-weights: a header-only part is accepted" 0
expect_eq "merge-weights: a header-only part adds nothing" "$(grep -vc '^#' <<< "$out")" "2"
run_cmd bash "$SH" --merge-weights "$T_TMP/cw_hdr" "$T_TMP/cw_hdr"
expect_rc "merge-weights: all header-only exits 0" 0
expect_eq "merge-weights: all header-only prints only the header" "$out" "$HDR"
printf '%s\n' "$out" > "$T_TMP/mw_hdr_out"
run_cmd bash "$SH" --check-weights "$T_TMP/mw_hdr_out"
expect_rc "merge-weights: a header-only merge fails check-weights" 2
expect_out_has "merge-weights: a header-only merge says no weight lines" "no weight lines"
printf '9.0 p/a\n' > "$T_TMP/mw_overlap"
run_cmd bash "$SH" --merge-weights "$T_TMP/mw1" "$T_TMP/mw2" "$T_TMP/mw_overlap"
expect_rc "merge-weights: overlapping paths exit 2" 2
expect_out_has "merge-weights: an overlap names the path" "p/a appears in more than one input"
run_cmd bash "$SH" --merge-weights "$T_TMP/mw1" "$T_TMP/mw_bad"
expect_rc "merge-weights: a malformed part exits 2" 2
expect_out_has "merge-weights: a malformed part is named" "mw_bad: malformed weights line 1"
run_cmd bash "$SH" --merge-weights "$T_TMP/mw_dupin"
expect_rc "merge-weights: a duplicate path inside one part exits 2" 2
expect_out_has "merge-weights: an in-part duplicate is named" "duplicate path dup"
run_cmd bash "$SH" --merge-weights "$T_TMP/mw1" "$T_TMP/nope"
expect_rc "merge-weights: a missing part exits 2" 2
expect_out_has "merge-weights: a missing part is named" "nope: cannot read"
run_cmd bash "$SH" --merge-weights "$T_TMP/mw1" "$T_TMP/mw_dir"
expect_rc "merge-weights: a directory part exits 2" 2
expect_out_has "merge-weights: a directory part is unreadable" "mw_dir: cannot read"
run_cmd bash "$SH" --merge-weights "$T_TMP/mw1" "$T_TMP/mw_zero"
expect_rc "merge-weights: an empty part exits 2" 2
expect_out_has "merge-weights: an empty part is named" "mw_zero: is empty"
run_cmd bash "$SH" --merge-weights "$T_TMP/mw_one"
expect_rc "merge-weights: a single file passes through" 0
expect_eq "merge-weights: a single file keeps its line" "$(grep -v '^#' <<< "$out")" "1.0 a"
printf '1.0 a' > "$T_TMP/mw_nonl"
run_cmd bash "$SH" --merge-weights "$T_TMP/mw_nonl" "$T_TMP/mw2"
expect_rc "merge-weights: a part without a trailing newline merges" 0
expect_eq "merge-weights: that merge holds three paths" "$(grep -vc '^#' <<< "$out")" "3"
run_cmd bash "$SH" --check-weights "$T_TMP/mw_dir"
expect_rc "check-weights: a directory exits 2" 2
run_cmd bash "$SH" --check-weights "$T_TMP/mw_one" extra
expect_rc "check-weights: an extra argument exits 2" 2
run_cmd bash "$SH" --merge-weights
expect_rc "merge-weights: no args exits 2" 2
run_cmd bash "$SH" --weights-from "$T_TMP/ci.log"
printf '%s\n' "$out" > "$T_TMP/mw_real"
run_cmd bash "$SH" --merge-weights "$T_TMP/mw_real" "$T_TMP/mw2"
expect_rc "merge-weights: a --weights-from output is a valid input" 0
expect_eq "merge-weights: that merge holds all four paths" "$(grep -vc '^#' <<< "$out")" "4"

# --- --blend-weights --------------------------------------------------------------------------------------------------
BHDR="# Seconds per file: moving average of CI main runs (30% newest run, 70% previous)."
# blend <prev> <new>: stdout of the blend into $bout, its stderr into $berr, the exit status into $brc.
blend() { brc=0; bout="$(bash "$SH" --blend-weights "$1" "$2" 2> "$T_TMP/bl_err")" || brc=$?; berr="$(cat "$T_TMP/bl_err")"; }
printf '10.0 p/a\n100.0 p/b\n0.1 p/r1\n0.2 p/r2\n3 p/c\n7.0 p/gone\n' > "$T_TMP/bl_prev"
printf '20.0 p/a\n50.0 p/b\n0.2 p/r1\n0.3 p/r2\n3 p/c\n5.5 p/fresh\n' > "$T_TMP/bl_new"
blend "$T_TMP/bl_prev" "$T_TMP/bl_new"
expect_eq "blend-weights: exit 0" "$brc" "0"
expect_eq "blend-weights: EMA, rounding, integers, new path, dropped path" "$(tr '\n' '|' <<< "$bout")" \
  "$BHDR|13.0 p/a|85.0 p/b|3.0 p/c|5.5 p/fresh|0.1 p/r1|0.2 p/r2|"
expect_eq "blend-weights: the stderr summary counts all three" "$berr" "blend: blended=5 new=1 dropped=1"
printf '%s\n' "$bout" > "$T_TMP/bl_out"
run_cmd bash "$SH" --check-weights "$T_TMP/bl_out"
expect_rc "blend-weights: the output passes check-weights" 0
printf 'mocked p/a\nmocked p/b\nmocked p/c\nmocked p/fresh\n' > "$T_TMP/in_bl"
run_cmd bash "$SH" 1/2 --weights "$T_TMP/bl_out" < "$T_TMP/in_bl"
expect_rc "blend-weights: the output drives shard 1/2" 0
bl_s1="$out"
run_cmd bash "$SH" 2/2 --weights "$T_TMP/bl_out" < "$T_TMP/in_bl"
expect_rc "blend-weights: the output drives shard 2/2" 0
expect_eq "blend-weights: the two shards together hold every input path" \
  "$(printf '%s\n%s\n' "$bl_s1" "$out" | grep . | sed 's/^[^ ]* //' | LC_ALL=C sort | tr '\n' ' ')" "p/a p/b p/c p/fresh "
printf '99999999999999999999.0 p/big\n' > "$T_TMP/bl_huge"
blend "$T_TMP/bl_huge" "$T_TMP/bl_huge"
expect_eq "blend-weights: a huge weight exits 2" "$brc" "2"
expect_eq "blend-weights: a huge weight is named" "$berr" "shard.sh: $T_TMP/bl_huge: weight too large on line 1"
expect_eq "blend-weights: a huge weight prints nothing on stdout" "$bout" ""
printf '1.0 p/a\n' > "$T_TMP/bl_ok"
blend "$T_TMP/bl_ok" "$T_TMP/bl_huge"
expect_eq "blend-weights: a huge NEW weight exits 2" "$brc" "2"
expect_eq "blend-weights: a huge NEW weight names the NEW file" "$berr" "shard.sh: $T_TMP/bl_huge: weight too large on line 1"
printf '200000000.0 p/lim\n' > "$T_TMP/bl_limit"
blend "$T_TMP/bl_limit" "$T_TMP/bl_limit"
expect_eq "blend-weights: a weight of exactly 2000000000 tenths exits 0" "$brc" "0"
printf '1.0 z/x\n2.0 z/y\n' > "$T_TMP/bl_zero"
blend "$T_TMP/bl_prev" "$T_TMP/bl_zero"
expect_eq "blend-weights: zero overlap returns NEW" "$(grep -v '^#' <<< "$bout" | tr '\n' '|')" "1.0 z/x|2.0 z/y|"
expect_eq "blend-weights: zero overlap summary" "$berr" "blend: blended=0 new=2 dropped=6"
printf '# c\n\n10.0 p/a\n\n# d\n100.0 p/b\n' > "$T_TMP/bl_cm"
printf '10.0 p/a\n100.0 p/b\n' > "$T_TMP/bl_nocm"
printf '20.0 p/a\n50.0 p/b\n' > "$T_TMP/bl_new2"
blend "$T_TMP/bl_cm" "$T_TMP/bl_new2"
cm_out="$bout"
blend "$T_TMP/bl_nocm" "$T_TMP/bl_new2"
expect_eq "blend-weights: comments and blanks in PREV are ignored" "$cm_out" "$bout"
printf '# c\n\n20.0 p/a\n\n50.0 p/b\n' > "$T_TMP/bl_new2cm"
blend "$T_TMP/bl_nocm" "$T_TMP/bl_new2cm"
expect_eq "blend-weights: comments and blanks in NEW are ignored" "$cm_out" "$bout"
printf '10.0 p/a\n100.0 p/b' > "$T_TMP/bl_nonl"
printf '20.0 p/a\n50.0 p/b' > "$T_TMP/bl_new2nonl"
blend "$T_TMP/bl_nonl" "$T_TMP/bl_new2"
expect_eq "blend-weights: PREV without a trailing newline is read in full" "$cm_out" "$bout"
blend "$T_TMP/bl_nocm" "$T_TMP/bl_new2nonl"
expect_eq "blend-weights: NEW without a trailing newline is read in full" "$cm_out" "$bout"
printf '65.0 q/b\n1.5 q/a\n0.0 q/z\n' > "$T_TMP/bl_self"
blend "$T_TMP/bl_self" "$T_TMP/bl_self"
expect_eq "blend-weights: blending a file with itself keeps its data lines" "$(grep -v '^#' <<< "$bout" | tr '\n' '|')" "1.5 q/a|65.0 q/b|0.0 q/z|"
expect_eq "blend-weights: the output starts with the header" "$(head -n 1 <<< "$bout")" "$BHDR"
for bad in "nope:cannot read" "mw_dir:cannot read" "mw_zero:is empty" "cw_hdr:no weight lines" "mw_bad:malformed weights line 1" "mw_dupin:duplicate path dup"; do
  f="$T_TMP/${bad%%:*}"
  run_cmd bash "$SH" --blend-weights "$f" "$T_TMP/bl_new"
  expect_rc "blend-weights: PREV ${bad%%:*} exits 2" 2
  expect_out_has "blend-weights: PREV ${bad%%:*} is named" "${bad%%:*}: ${bad#*:}"
  run_cmd bash "$SH" --blend-weights "$T_TMP/bl_prev" "$f"
  expect_rc "blend-weights: NEW ${bad%%:*} exits 2" 2
  expect_out_has "blend-weights: NEW ${bad%%:*} is named" "${bad%%:*}: ${bad#*:}"
done
run_cmd bash "$SH" --blend-weights "$T_TMP/bl_prev"
expect_rc "blend-weights: one argument exits 2" 2
expect_out_has "blend-weights: one argument prints usage" "usage: shard.sh"
run_cmd bash "$SH" --blend-weights "$T_TMP/bl_prev" "$T_TMP/bl_new" "$T_TMP/bl_new"
expect_rc "blend-weights: three arguments exit 2" 2
expect_out_has "blend-weights: three arguments print usage" "usage: shard.sh"

# The real weights file parses (every line well formed).
run_cmd bash "$SH" 1/1 < /dev/null
expect_rc "the tracked weights.txt parses" 0

# The real 4-shard partition: the files and classes are discovered the way run.sh does (the same find calls and the
# `# test-class:` marker in the first 10 lines), then split by the real shard.sh and the tracked weights.txt.
repo="$(cd "$here/../.." && pwd)"
{
  find "$repo/platform" -name 'test_*.sh' | LC_ALL=C sort
  find "$repo/apps" -mindepth 2 -maxdepth 2 -name 'test_*.sh' 2> /dev/null | LC_ALL=C sort
  find "$repo/templates" -mindepth 2 -maxdepth 2 -name 'test_*.sh' 2> /dev/null | LC_ALL=C sort
} | sed "s#^$repo/##" > "$T_TMP/real_files"
: > "$T_TMP/real_in"
while IFS= read -r f; do
  cls=mocked
  m="$(head -n 10 -- "$repo/$f" | sed -n -E 's/^[[:space:]]*#[[:space:]]*test-class:[[:space:]]*(docker|heavy)[[:space:]]*$/\1/p' | head -n 1)"
  [ -n "$m" ] && cls="$m"
  echo "$cls $f" >> "$T_TMP/real_in"
done < "$T_TMP/real_files"
: > "$T_TMP/real_union"
for i in 1 2 3 4; do
  bash "$SH" "$i/4" < "$T_TMP/real_in" > "$T_TMP/real_s$i"
  cat "$T_TMP/real_s$i" >> "$T_TMP/real_union"
done
# #291: no shard of 4 holds two apps/birthdays/ files weighing over 50 s each (the image, Go -race and web tests).
expect_eq "real partition: the heavy apps/birthdays files are on different shards" \
  "$(awk 'FNR == NR { if (!/^#/ && $1 > 50) w[$2] = 1; next } FILENAME != cur { cur = FILENAME; n = 0 }
    /^apps\/birthdays\// && ($1 in w) && ++n == 2 { print FILENAME }' "$here/weights.txt" "$T_TMP"/real_s? |
    tr '\n' ' ')" ""
expect_eq "real partition: the sorted union of 4 shards is the sorted input" \
  "$(LC_ALL=C sort "$T_TMP/real_union" | md5sum)" "$(LC_ALL=C sort "$T_TMP/real_files" | md5sum)"
expect_eq "real partition: the file count matches (no overlap, no gap)" \
  "$(wc -l < "$T_TMP/real_union" | tr -d ' ')" "$(wc -l < "$T_TMP/real_files" | tr -d ' ')"
# Docker spread on the real partition (tracked weights, class defaults for unlisted files, same group keys as shard.sh).
# The Docker assert must fail against a variant that skips phase 1; the total assert is a guard (it passes on the old
# algorithm too) and must fail against a variant that skips phase 2 (Docker groups only, the rest unplaced).
PSW="$here/weights.txt"
bounds_hold "real partition" 4 "$T_TMP/real_in"
unset PSW
expect_eq "real partition: at least one test file was discovered" "$([ -s "$T_TMP/real_files" ] && echo yes || echo no)" "yes"
expect_eq "weights.txt has no duplicate paths" "$(awk '!/^#/ && NF { c[$2]++ } END { for (p in c) if (c[p] > 1) print p }' "$here/weights.txt" | tr '\n' ' ')" ""

# stale_paths <weights-file>: up to 5 of its paths that name no file in the repo. A discovered test file without an
# entry is allowed (it weighs its class default).
stale_paths() {
  awk '!/^#/ && NF { print $2 }' "$1" | while IFS= read -r p; do [ -e "$repo/$p" ] || echo "$p"; done |
    head -n 5 | tr '\n' ' '
}
expect_eq "weights.txt names no missing test file" "$(stale_paths "$here/weights.txt")" ""
{ cat "$here/weights.txt"; echo "1.0 platform/gone/test_gone.sh"; } > "$T_TMP/w_stale"
expect_eq "a stale weights.txt path is caught" "$(stale_paths "$T_TMP/w_stale")" "platform/gone/test_gone.sh "

# --- run.sh TEST_SHARD ------------------------------------------------------------------------------------------------
S="$T_TMP/repo"
mkdir -p "$S/platform/test" "$S/platform/a"
cp -- "$here/run.sh" "$here/shard.sh" "$S/platform/test/"
printf '3.0 platform/a/test_1.sh\n2.0 platform/a/test_2.sh\n1.0 platform/a/test_3.sh\n' > "$S/platform/test/weights.txt"
for n in 1 2 3; do printf '#!/usr/bin/env bash\necho "ran %s" >> "%s/ran"\n' "$n" "$T_TMP" > "$S/platform/a/test_$n.sh"; done
R="$S/platform/test/run.sh"

: > "$T_TMP/ran"
run_cmd "${ENVU[@]}" TEST_SHARD=1/2 bash "$R"
expect_rc "TEST_SHARD=1/2 passes" 0
expect_out_has "the decision line names the shard" "files=1 shard=1/2 of=3"
run_cmd "${ENVU[@]}" TEST_SHARD=2/2 bash "$R"
expect_rc "TEST_SHARD=2/2 passes" 0
expect_out_has "shard 2 holds the other two" "files=2 shard=2/2 of=3"
expect_eq "across both shards every file ran once" "$(LC_ALL=C sort "$T_TMP/ran" | tr '\n' ' ')" "ran 1 ran 2 ran 3 "

# TEST_SHARD_WEIGHTS: the partition follows the named file (here test_3 is the heavy one and sits alone on shard 1).
run_cmd "${ENVU[@]}" TEST_SHARD=1/2 bash "$R"
expect_out_has "knob unset: the decision line says weights=default" " weights=default"
run_cmd "${ENVU[@]}" TEST_SHARD=1/2 TEST_SHARD_WEIGHTS= bash "$R"
expect_out_has "knob empty: the decision line says weights=default" " weights=default"
printf '1.0 platform/a/test_1.sh\n1.0 platform/a/test_2.sh\n9.0 platform/a/test_3.sh\n' > "$T_TMP/w_knob"
: > "$T_TMP/ran"
run_cmd "${ENVU[@]}" TEST_SHARD=1/2 TEST_SHARD_WEIGHTS="$T_TMP/w_knob" bash "$R"
expect_rc "the knob: shard 1 passes" 0
expect_out_has "the knob: the decision line names the file" "weights=$T_TMP/w_knob"
expect_out_has "the knob: shard 1 holds only the heavy file" "files=1 shard=1/2 of=3"
expect_eq "the knob: shard 1 ran the heavy file" "$(cat "$T_TMP/ran")" "ran 3"
: > "$T_TMP/ran"
run_cmd "${ENVU[@]}" TEST_SHARD=2/2 TEST_SHARD_WEIGHTS="$T_TMP/w_knob" bash "$R"
expect_out_has "the knob: shard 2 holds the other two" "files=2 shard=2/2 of=3"
expect_eq "the knob: shard 2 ran the other two" "$(LC_ALL=C sort "$T_TMP/ran" | tr '\n' ' ')" "ran 1 ran 2 "

: > "$T_TMP/ran"
run_cmd "${ENVU[@]}" TEST_SHARD=1/2 TEST_SHARD_WEIGHTS="$T_TMP/nope" bash "$R"
expect_rc "an unreadable knob file exits 2" 2
expect_out_has "an unreadable knob file is a shard.sh failure" "shard.sh failed"
expect_eq "an unreadable knob file runs no test" "$(cat "$T_TMP/ran")" ""

run_cmd "${ENVU[@]}" TEST_SHARD_WEIGHTS="$T_TMP/nope" bash "$R"
expect_rc "the knob without TEST_SHARD is ignored, even unreadable" 0
expect_out_lacks "unsharded output has no weights= text" "weights="
unsharded_with="$(grep -o 'binding=.*' <<< "$out")"
run_cmd "${ENVU[@]}" bash "$R"
expect_eq "unsharded decision line is identical with the knob set or not" "$(grep -o 'binding=.*' <<< "$out")" "$unsharded_with"

: > "$T_TMP/ran"
run_cmd "${ENVU[@]}" TEST_SHARD=4/4 bash "$R" platform/a/test_3.sh
expect_rc "an empty shard exits 0" 0
expect_out_has "an empty shard says so" "run.sh: no files in this shard"
expect_eq "an empty shard runs nothing" "$(cat "$T_TMP/ran")" ""

run_cmd "${ENVU[@]}" TEST_SHARD=3/2 bash "$R"
expect_rc "a bad TEST_SHARD exits 2" 2
expect_out_has "a bad TEST_SHARD is named" "TEST_SHARD must be"
for spec in 0/2 1/100 abc; do
  run_cmd "${ENVU[@]}" TEST_SHARD="$spec" bash "$R" platform/a/test_3.sh
  expect_rc "TEST_SHARD=$spec exits 2" 2
done

# A root without shard.sh refuses a sharded run and names it.
S2="$T_TMP/repo_noshard"
mkdir -p "$S2/platform/test" "$S2/platform/a"
cp -- "$here/run.sh" "$S2/platform/test/"
cp -- "$S/platform/a/test_3.sh" "$S2/platform/a/"
run_cmd "${ENVU[@]}" TEST_SHARD=1/2 bash "$S2/platform/test/run.sh" platform/a/test_3.sh
expect_rc "TEST_SHARD without shard.sh exits 2" 2
expect_out_has "the missing shard.sh is named" "shard.sh"

# ENVU strips an outer TEST_SHARD so it never leaks into a suite.
TEST_SHARD=2/4 run_cmd "${ENVU[@]}" bash -c 'echo "[${TEST_SHARD:-}]"'
expect_eq "ENVU unsets TEST_SHARD" "$out" "[]"

# The children never see TEST_SHARD, so a nested runner cannot shard again.
printf '#!/usr/bin/env bash\necho "child shard=[${TEST_SHARD:-}]"\n' > "$S/platform/a/test_1.sh"
run_cmd "${ENVU[@]}" TEST_SHARD=1/1 TEST_VERBOSE=1 bash "$R" platform/a/test_1.sh
expect_out_has "TEST_SHARD is unset for the children" "child shard=[]"

# ENVU strips an outer TEST_SHARD_WEIGHTS, and the children never see it.
TEST_SHARD_WEIGHTS=x run_cmd "${ENVU[@]}" bash -c 'echo "[${TEST_SHARD_WEIGHTS:-}]"'
expect_eq "ENVU unsets TEST_SHARD_WEIGHTS" "$out" "[]"
printf '#!/usr/bin/env bash\necho "child weights=[${TEST_SHARD_WEIGHTS:-}]"\n' > "$S/platform/a/test_1.sh"
run_cmd "${ENVU[@]}" TEST_SHARD=1/1 TEST_SHARD_WEIGHTS="$T_TMP/w_knob" TEST_VERBOSE=1 bash "$R" platform/a/test_1.sh
expect_out_has "TEST_SHARD_WEIGHTS is unset for the children" "child weights=[]"

t_finish
