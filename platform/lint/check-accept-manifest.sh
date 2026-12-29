#!/usr/bin/env bash
# check-accept-manifest.sh: the local acceptance harness manifest contract `make lint` enforces. Each problem prints
# `<path>: <reason>` on stdout and the script exits 1 (2 on usage or a git/tool failure).
#
#   platform/lint/check-accept-manifest.sh [--root DIR] [--app NAME]
#
# For every tracked file under apps/<app>/testdata/accept/ (only that app with --app; an app without any is clean):
#   1. it is manifest.json or scenarios/<name>.json (name ^[a-z][a-z0-9-]{0,31}$), a regular file, not a symlink,
#      1-16384 bytes, no NUL byte, strict JSON (NaN and Infinity refused);
#   2. the two shapes carry exactly the keys, types and regexes of "Manifest contract" in platform/accept/README.md
#      (closed key sets per op
#      and per expect shape, unique expect ids, expect_mismatch naming an own expect id, jobs declared in app.yaml,
#      body_file present in testdata/calls/, trivial naming an existing scenario);
#   3. control coverage: every expect id of a scenario whose expect_mismatch is null (other than the scenario named
#      default) is the expect_mismatch of a control file of the same app;
#   4. every string holding an @ is exactly @recipient, @personal_<id|{{hub:name}}> or a name@example.test address, and no
#      string holds a secret (dak_, a Discord webhook URL, "Bearer ", a PEM header).
set -uo pipefail

root=""
only_app=""
while [ $# -gt 0 ]; do
  case "$1" in
    --root) [ $# -ge 2 ] || { echo "missing value for --root" >&2; exit 2; }; root="$2"; shift 2 ;;
    --app) [ $# -ge 2 ] || { echo "missing value for --app" >&2; exit 2; }; only_app="$2"; shift 2 ;;
    -h | --help) sed -n '2,18p' "$0"; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
[ -n "$root" ] || root="$(git rev-parse --show-toplevel)" || exit 2
if [ -n "$only_app" ] && ! [[ "$only_app" =~ ^[a-z][a-z0-9-]{1,30}$ ]]; then
  echo "invalid --app: $only_app" >&2
  exit 2
fi

here="$(cd "$(dirname "$0")" && pwd)"
yslib="$here/../lib/yaml-subset.sh"
[ -r "$yslib" ] || { echo "check-accept-manifest: $yslib is missing" >&2; exit 2; }
# shellcheck disable=SC1090
. "$yslib"

work="$(mktemp -d)" || exit 2
trap 'rm -rf "$work"' EXIT

# The tracked lists are read first: a git failure (bad --root) must fail closed, not pass on zero files.
git -C "$root" ls-files -z -- "apps/${only_app:-*}/testdata/accept/**" > "$work/accept.lst" \
  || { echo "check-accept-manifest: git ls-files failed in $root" >&2; exit 2; }
git -C "$root" ls-files -z -- "apps/${only_app:-*}/testdata/calls/*" > "$work/calls.lst" \
  || { echo "check-accept-manifest: git ls-files failed in $root" >&2; exit 2; }

# apps: the distinct app directories that hold accept files.
declare -A seen=()
apps=()
while IFS= read -r -d '' rel; do
  rest="${rel#apps/}"
  app="${rest%%/*}"
  if [ -z "${seen[$app]:-}" ]; then
    seen[$app]=1
    apps+=("$app")
  fi
done < "$work/accept.lst"

# declared_jobs <app>: the job names in the app's app.yaml, one per line, into $work/jobs-<app>.txt.
declared_jobs() {
  local app="$1" yaml="$root/apps/$1/app.yaml" flat="$work/flat-$1.tsv" out="$work/jobs-$1.txt" i=0
  : > "$out"
  [ -f "$yaml" ] || return 0
  ys_flatten < "$yaml" > "$flat" 2> /dev/null || return 1
  while ys_has "$flat" "jobs[$i]/name"; do
    ys_get "$flat" "jobs[$i]/name" >> "$out"
    i=$((i + 1))
    [ "$i" -le 200 ] || break
  done
  return 0
}

overall=0
for app in "${apps[@]}"; do
  if ! declared_jobs "$app"; then
    echo "apps/$app/app.yaml: is outside the supported YAML subset"
    overall=1
    continue
  fi
  rc=0
  python3 -I - "$root" "$app" "$work/accept.lst" "$work/calls.lst" "$work/jobs-$app.txt" << 'PY' || rc=$?
import json, os, re, sys

root, app, accept_lst, calls_lst, jobs_file = sys.argv[1:6]
MAX_BYTES = 16384
prefix = "apps/%s/testdata/accept/" % app
calls_prefix = "apps/%s/testdata/calls/" % app

def read_list(path):
    with open(path, "rb") as f:
        return [p.decode() for p in f.read().split(b"\0") if p]

accept = [p for p in read_list(accept_lst) if p.startswith(prefix)]
calls = set(read_list(calls_lst))
with open(jobs_file, encoding="utf-8") as f:
    app_jobs = set(l.strip() for l in f if l.strip())

problems = []
def problem(rel, msg):
    problems.append("%s: %s" % (rel, msg))

# Strict-JSON helpers (refuse, pairs): copies also live in accept-lib.sh, accept-verbs.sh and interp.py; change all four together.
def refuse(c):
    raise ValueError(c)

def pairs(items):
    seen = {}
    for key, value in items:
        if key in seen:
            raise ValueError("duplicate key " + key)
        seen[key] = value
    return seen

def strings(v):
    if isinstance(v, str):
        yield v
    elif isinstance(v, list):
        for x in v:
            yield from strings(x)
    elif isinstance(v, dict):
        for k, x in v.items():
            yield k
            yield from strings(x)

# The destination tokens the interpreter understands (@recipient, @personal_<hub id>) or a whole @example.test address.
ADDR_OK = re.compile(r"^(@recipient|@personal_([0-9]+|\{\{hub:[a-z][a-z0-9_]{0,31}\}\})|[A-Za-z0-9._%+-]+@example\.test)\Z")

SECRETS = ("dak_", "discord.com/api/webhooks", "Bearer ", "-----BEGIN")

def scan(rel, doc):
    for s in strings(doc):
        # Fail closed: a string holding an @ must be exactly a destination token or an @example.test address.
        if "@" in s and not ADDR_OK.match(s):
            problem(rel, "contains an address other than @example.test (found '%s')" % s[:40].replace("\n", " "))
            return
        for sec in SECRETS:
            if sec in s:
                problem(rel, "contains a secret-looking string (%s)" % sec.strip())
                return

def is_int(v):
    return isinstance(v, int) and not isinstance(v, bool)

NAME_RE = re.compile(r"^[a-z][a-z0-9-]{0,31}$")
IDENT_RE = re.compile(r"^[a-z][a-z0-9]{0,15}$")
EXPID_RE = re.compile(r"^[a-z][a-z0-9-]{0,47}$")
TABLE_RE = re.compile(r"^[a-z_][a-z0-9_]{0,62}$")
SAVE_RE = re.compile(r"^[a-z][a-z0-9_]{0,31}$")

def closed(rel, where, obj, required, optional=()):
    ok = True
    if not isinstance(obj, dict):
        problem(rel, "%s must be an object" % where)
        return False
    for k in obj:
        if k not in required and k not in optional:
            problem(rel, "%s has unknown key %s" % (where, k))
            ok = False
    for k in required:
        if k not in obj:
            problem(rel, "%s is missing key %s" % (where, k))
            ok = False
    return ok

def who(rel, w, st, identities):
    a = st.get("as")
    if not isinstance(a, str) or (identities and a not in identities):
        problem(rel, "%s.as must be one of the manifest identities" % w)

docs = {}
for rel in accept:
    base = rel[len(prefix):]
    if base == "manifest.json":
        kind = "manifest"
    elif re.match(r"^scenarios/[a-z][a-z0-9-]{0,31}\.json$", base):
        kind = "scenario"
    else:
        problem(rel, "bad accept file name (want manifest.json or scenarios/<name>.json, name ^[a-z][a-z0-9-]{0,31}$)")
        continue
    f = os.path.join(root, rel)
    if os.path.islink(f):
        problem(rel, "is a symlink")
        continue
    if not os.path.isfile(f):
        problem(rel, "is tracked but missing or not a regular file")
        continue
    size = os.path.getsize(f)
    if size < 1 or size > MAX_BYTES:
        problem(rel, "is %d bytes (must be 1-%d)" % (size, MAX_BYTES))
        continue
    with open(f, "rb") as fh:
        raw = fh.read()
    if b"\0" in raw:
        problem(rel, "contains a NUL byte")
        continue
    try:
        doc = json.loads(raw.decode("utf-8"), parse_constant=refuse, object_pairs_hook=pairs)
    except Exception as err:
        problem(rel, "is not valid JSON (%s)" % str(err)[:200])
        continue
    scan(rel, doc)
    docs[rel] = (kind, base, doc)

manifest_rel = prefix + "manifest.json"
manifest = None
if manifest_rel in docs:
    manifest = docs[manifest_rel][2]
scen = {rel: d for rel, d in docs.items() if d[0] == "scenario"}

# manifest
identities = set()
mjobs = set()
if manifest is not None:
    rel = manifest_rel
    if closed(rel, "manifest", manifest, ("version", "identities", "jobs", "trivial"), ("reset_tables",)):
        if not is_int(manifest["version"]) or manifest["version"] != 1:
            problem(rel, "version must be 1")
        ids = manifest["identities"]
        if not isinstance(ids, list) or not 1 <= len(ids) <= 8 or not all(isinstance(i, str) and IDENT_RE.match(i) for i in ids) or len(set(ids)) != len(ids):
            problem(rel, "identities must be 1-8 distinct names matching ^[a-z][a-z0-9]{0,15}$")
        else:
            identities = set(ids)
        jobs = manifest["jobs"]
        if not isinstance(jobs, dict) or not jobs:
            problem(rel, "jobs must be a non-empty object")
        else:
            for j, cfg in jobs.items():
                if j not in app_jobs:
                    problem(rel, "job %s is not declared in apps/%s/app.yaml" % (j, app))
                else:
                    mjobs.add(j)
                if closed(rel, "jobs.%s" % j, cfg, (), ("settle_ignore_scheduled",)):
                    v = cfg.get("settle_ignore_scheduled", False)
                    if not isinstance(v, bool):
                        problem(rel, "jobs.%s.settle_ignore_scheduled must be true or false" % j)
        triv = manifest["trivial"]
        stems = set(d[1][len("scenarios/"):-len(".json")] for d in scen.values())
        if not isinstance(triv, str) or triv not in stems:
            problem(rel, "trivial must name an existing scenario")
        if "reset_tables" in manifest:
            rt = manifest["reset_tables"]
            if not isinstance(rt, list) or not 1 <= len(rt) <= 16 or not all(isinstance(t, str) and TABLE_RE.match(t) for t in rt):
                problem(rel, "reset_tables must be a list of 1-16 identifiers matching ^[a-z_][a-z0-9_]{0,62}$")
    if not scen:
        problem(rel, "manifest.json has no scenario under scenarios/")
elif scen:
    for rel in scen:
        problem(rel, "scenario present without manifest.json")

# scenarios
controls = set()   # expect ids named by a control of this app
parsed = {}
for rel, (kind, base, doc) in scen.items():
    stem = base[len("scenarios/"):-len(".json")]
    if not closed(rel, "scenario", doc, ("name", "description", "expect_mismatch", "steps")):
        continue
    if doc["name"] != stem or not isinstance(doc["name"], str) or not NAME_RE.match(doc["name"]):
        problem(rel, "name must equal the file stem and match ^[a-z][a-z0-9-]{0,31}$")
    if not isinstance(doc["description"], str):
        problem(rel, "description must be a string")
    steps = doc["steps"]
    if not isinstance(steps, list) or not steps:
        problem(rel, "steps must be a non-empty list")
        continue
    expect_ids = []
    for n, st in enumerate(steps):
        w = "steps[%d]" % n
        if not isinstance(st, dict) or not isinstance(st.get("op"), str):
            problem(rel, "%s must be an object with a string op" % w)
            continue
        op = st["op"]
        if op == "call":
            if closed(rel, w, st, ("op", "as", "method", "path"), ("body", "body_file", "status", "save")):
                who(rel, w, st, identities)
                if st["method"] not in ("GET", "POST", "PUT", "PATCH", "DELETE"):
                    problem(rel, "%s.method must be GET, POST, PUT, PATCH or DELETE" % w)
                if not isinstance(st["path"], str) or not st["path"].startswith("/api/"):
                    problem(rel, "%s.path must start with /api/" % w)
                if "body" in st and "body_file" in st:
                    problem(rel, "%s has both body and body_file" % w)
                if "body" in st and not isinstance(st["body"], dict):
                    problem(rel, "%s.body must be an object" % w)
                if "body_file" in st:
                    bf = st["body_file"]
                    if not isinstance(bf, str) or not NAME_RE.match(bf) or (calls_prefix + bf + ".json") not in calls:
                        problem(rel, "%s.body_file does not name a tracked fixture in testdata/calls/" % w)
                if "status" in st and (not is_int(st["status"]) or not 100 <= st["status"] <= 599):
                    problem(rel, "%s.status must be an HTTP status integer" % w)
                if "save" in st:
                    sv = st["save"]
                    if not isinstance(sv, dict) or not all(SAVE_RE.match(k) and isinstance(v, str) and v for k, v in sv.items()):
                        problem(rel, "%s.save must map names to response field names" % w)
        elif op == "ntfy_setup":
            if closed(rel, w, st, ("op", "as")):
                who(rel, w, st, identities)
        elif op == "destination":
            if closed(rel, w, st, ("op", "as", "kind", "label", "save")):
                who(rel, w, st, identities)
                if st["kind"] not in ("discord", "webhook"):
                    problem(rel, "%s.kind must be discord or webhook" % w)
                if not isinstance(st["label"], str) or not 1 <= len(st["label"]) <= 50:
                    problem(rel, "%s.label must be a 1-50 character string" % w)
                if not isinstance(st["save"], str) or not SAVE_RE.match(st["save"]):
                    problem(rel, "%s.save must be a name" % w)
        elif op == "run_job":
            if closed(rel, w, st, ("op", "job", "at")):
                if st["job"] not in mjobs:
                    problem(rel, "%s.job %s is not a key of manifest jobs declared in app.yaml" % (w, st["job"]))
                if not isinstance(st["at"], str) or not st["at"]:
                    problem(rel, "%s.at must be a non-empty string" % w)
        elif op == "expect":
            shapes = [k for k in ("key", "absent", "sink", "runs") if k in st]
            if len(shapes) != 1:
                problem(rel, "%s must have exactly one of key, absent, sink, runs" % w)
                continue
            shape = shapes[0]
            req = ["op", "id", shape]
            opt = []
            if shape == "key":
                req.append("deliveries")
                opt.append("channel")
            if not closed(rel, w, st, req, opt):
                continue
            eid = st["id"]
            if not isinstance(eid, str) or not EXPID_RE.match(eid):
                problem(rel, "%s.id must match ^[a-z][a-z0-9-]{0,47}$" % w)
            elif eid in expect_ids:
                problem(rel, "%s.id %s is not unique in the file" % (w, eid))
            else:
                expect_ids.append(eid)
            if shape in ("key", "absent") and (not isinstance(st[shape], str) or not st[shape]):
                problem(rel, "%s.%s must be a non-empty string" % (w, shape))
            if shape == "key":
                if "channel" in st and not isinstance(st["channel"], str):
                    problem(rel, "%s.channel must be a string" % w)
                dl = st["deliveries"]
                if not isinstance(dl, list) or not all(closed(rel, w + ".deliveries[]", d, ("destination", "state")) and isinstance(d["destination"], str) and isinstance(d["state"], str) for d in dl):
                    problem(rel, "%s.deliveries must be a list of {destination, state} strings" % w)
            if shape == "sink":
                sk = st["sink"]
                if closed(rel, w + ".sink", sk, ("dest",), ("min", "body_contains")):
                    if not isinstance(sk["dest"], str) or not sk["dest"]:
                        problem(rel, "%s.sink.dest must be a non-empty string" % w)
                    if "min" in sk and (not is_int(sk["min"]) or sk["min"] < 0):
                        problem(rel, "%s.sink.min must be a non-negative integer" % w)
                    if "body_contains" in sk and not isinstance(sk["body_contains"], str):
                        problem(rel, "%s.sink.body_contains must be a string" % w)
            if shape == "runs":
                rn = st["runs"]
                if closed(rel, w + ".runs", rn, ("job", "count")):
                    if rn["job"] not in app_jobs:
                        problem(rel, "%s.runs.job %s is not declared in apps/%s/app.yaml" % (w, rn["job"], app))
                    if not is_int(rn["count"]) or rn["count"] < 0:
                        problem(rel, "%s.runs.count must be a non-negative integer" % w)
        else:
            problem(rel, "%s has unknown op %s" % (w, op))
    em = doc["expect_mismatch"]
    if em is not None:
        if not isinstance(em, str) or em not in expect_ids:
            problem(rel, "expect_mismatch must be null or the id of an expect step of this file")
        else:
            controls.add(em)
    parsed[rel] = (doc, expect_ids)

for rel, (doc, expect_ids) in parsed.items():
    if doc["expect_mismatch"] is None and doc["name"] != "default":
        for eid in expect_ids:
            if eid not in controls:
                problem(rel, "expect id %s has no control" % eid)

for p in problems:
    print(p)
sys.exit(1 if problems else 0)
PY
  case "$rc" in
    0) ;;
    1) overall=1 ;;
    *) echo "check-accept-manifest: checker failed for $app (rc=$rc)" >&2; exit 2 ;;
  esac
done

exit "$overall"
