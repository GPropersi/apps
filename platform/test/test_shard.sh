#!/usr/bin/env bash
# Tests for shard.sh (partition, balance, order, class defaults, refusals, --weights-from) and run.sh's TEST_SHARD knob on
# a scratch root that holds copies of run.sh and shard.sh and fake test files.
# SC1091: sourced by relative path. SC2154: rc and out are set by run_cmd from lib.sh. SC2016: a fake file body is single-quoted on purpose.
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

# Cache groups pack whole: templates/<name>/, apps/<name>/ and platform/access/ files stay on one shard, other platform
# areas split per file. Groups: templates/t1 60, apps/a1 45, platform/access 30, platform/h/test_1 25, platform/h/test_2 20.
printf '50.0 templates/t1/test_a.sh\n10.0 templates/t1/test_b.sh\n40.0 apps/a1/test_a.sh\n5.0 apps/a1/test_b.sh\n' > "$W"
printf '15.0 platform/access/test_a.sh\n15.0 platform/access/sub/test_b.sh\n' >> "$W"
printf '25.0 platform/h/test_1.sh\n20.0 platform/h/test_2.sh\n' >> "$W"
awk '!/^#/ { print "mocked", $2 }' "$W" > "$T_TMP/in_grp"
# t1(60)->1, a1(45)->2, access(30)->2 (75), h1(25)->1 (85), h2(20)->2 (95).
expect_eq "groups: shard 1" "$(shard_of 1/2 "$T_TMP/in_grp" | tr '\n' ' ')" \
  "templates/t1/test_a.sh templates/t1/test_b.sh platform/h/test_1.sh "
expect_eq "groups: shard 2" "$(shard_of 2/2 "$T_TMP/in_grp" | tr '\n' ' ')" \
  "apps/a1/test_a.sh apps/a1/test_b.sh platform/access/test_a.sh platform/access/sub/test_b.sh platform/h/test_2.sh "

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

# The real weights file parses (every line well formed).
run_cmd bash "$SH" 1/1 < /dev/null
expect_rc "the tracked weights.txt parses" 0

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

: > "$T_TMP/ran"
run_cmd "${ENVU[@]}" TEST_SHARD=4/4 bash "$R" platform/a/test_3.sh
expect_rc "an empty shard exits 0" 0
expect_out_has "an empty shard says so" "run.sh: no files in this shard"
expect_eq "an empty shard runs nothing" "$(cat "$T_TMP/ran")" ""

run_cmd "${ENVU[@]}" TEST_SHARD=3/2 bash "$R"
expect_rc "a bad TEST_SHARD exits 2" 2
expect_out_has "a bad TEST_SHARD is named" "TEST_SHARD must be"

# The children never see TEST_SHARD, so a nested runner cannot shard again.
printf '#!/usr/bin/env bash\necho "child shard=[${TEST_SHARD:-}]"\n' > "$S/platform/a/test_1.sh"
run_cmd "${ENVU[@]}" TEST_SHARD=1/1 TEST_VERBOSE=1 bash "$R" platform/a/test_1.sh
expect_out_has "TEST_SHARD is unset for the children" "child shard=[]"

t_finish
