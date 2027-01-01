"""Scenario interpreter of the local acceptance harness (stdlib only; run as `python3 -I interp.py ...`).

Subcommands (all print problems to stderr and exit 2 on a harness problem):
  run --testdata DIR --scenario NAME --run-id ID     run one scenario file against the running stack, through the verb command
  list --testdata DIR [--scenario NAME] [--trivial]  one line per file to run: `scenario <name>` then `control <name> <id>`
  emails --testdata DIR --scenario NAME --run-id ID  one line per manifest identity: `<identity> <email>`
  reset-sql --testdata DIR                           the app-data reset statements, one per line (nothing when reset_tables is absent)

Exit codes of `run`: 0 every expectation met; 3 the first unmet expectation (exactly one `EXPECTATION-MISMATCH: <scenario> <id>:
<want> / <got>` line on stdout); 2 a harness error (unresolved placeholder, unexpected call status, failing verb, bad file).

Verbs run as `<verb command> verb <name> <args...>`; the command is accept-run.sh next to this file, or ACCEPT_VERB_CMD when
ACCEPT_TESTING=1. Every verb call is timed (ACCEPT_VERB_TIMEOUT, 900 s) and logged with its rc and duration. Verb stdout:
  call <email> <METHOD> <path> [body file]      `HTTP <code>` then the body
  uid <email>                                   users.id of the identity (seeded on first use)
  ntfy_setup <email> <identity>                 nothing
  destination <email> <kind> <label> <save>     `local=<id>` and `hub=<id>`
  run_job <job> <instant> [--ignore-scheduled]  nothing (returns once drained and settled)
  runs <job>                                    the count of new ok rows
  deliveries <key>                              `absent`, or `channel=<c>` and sorted `<destination>=<state>` lines
  records <save>                                the recorder's JSON for that saved destination's sink path
  scenario_start <name>                         nothing
"""

import argparse
import datetime
import hashlib
import json
import os
import re
import signal
import subprocess
import sys
import time
import zoneinfo

NAME_RE = re.compile(r"^[a-z][a-z0-9-]{0,31}$")
IDENT_RE = re.compile(r"^[a-z][a-z0-9]{0,15}$")
TABLE_RE = re.compile(r"^[a-z_][a-z0-9_]{0,62}$")
EMAIL_RE = re.compile(r"^[a-z][a-z0-9-]{0,15}@example\.test$")
PLACEHOLDER_RE = re.compile(r"\{\{([^{}]*)\}\}")
WHOLE_RE = re.compile(r"^\{\{([^{}]*)\}\}$")
AT_RE = re.compile(r"^([A-Za-z0-9_+/-]{1,64}):(\d{4}-\d{2}-\d{2}):(\d{2})$")
MAX_BYTES = 16384
MAX_OUT = 1048576
METHODS = ("GET", "POST", "PUT", "PATCH", "DELETE")


class HarnessError(Exception):
    """A problem of the harness or its input: exit 2, never a mismatch."""


class Mismatch(Exception):
    """The first unmet expectation: exit 3."""

    def __init__(self, scenario, exp_id, want, got):
        super().__init__(exp_id)
        self.line = "EXPECTATION-MISMATCH: %s %s: %s / %s" % (scenario, exp_id, oneline(want), oneline(got))


def mask(text):
    """Masks secrets the way accept_mask in accept-lib.sh does: dak_ keys, signing_secret values, fake-sink webhook tails."""
    text = re.sub(r"dak_[A-Za-z0-9_-]+", "dak_***", text)
    text = re.sub(r"(signing_secret[^A-Za-z0-9]{0,8})[A-Za-z0-9_+/=.-]+", r"\1***", text)
    return re.sub(r"(/api/webhooks/|/hook/)[A-Za-z0-9/_-]+", r"\1***", text)


def is_int(value):
    return isinstance(value, int) and not isinstance(value, bool)


def oneline(text, limit=300):
    text = "".join(ch if ch.isprintable() else " " for ch in str(text))
    return mask(text)[:limit]


def log(message):
    line = "%s interp %s" % (datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"), mask(message))
    print(line, file=sys.stderr, flush=True)
    path = os.environ.get("ACCEPT_LOG_FILE", "")
    if path:
        try:
            with open(path, "a", encoding="utf-8") as handle:
                handle.write(line + "\n")
        except OSError:
            pass


# refuse and pairs (strict JSON) are copied in accept-lib.sh, accept-verbs.sh and platform/lint/check-accept-manifest.sh; change all four together.
def refuse(token):
    raise ValueError("non-finite number " + token)


def pairs(items):
    seen = {}
    for key, value in items:
        if key in seen:
            raise ValueError("duplicate key " + key)
        seen[key] = value
    return seen


def parse_json(raw, what):
    try:
        return json.loads(raw, parse_constant=refuse, object_pairs_hook=pairs)
    except ValueError as err:
        raise HarnessError("%s is not valid JSON: %s" % (what, str(err)[:200])) from err


def save_value(doc, field, name):
    """The scalar a call's `save` field names. A plain field is a key of the answer; a dotted path walks it, each
    segment an object key or, on a list, a zero-based index (`batches.0.items.0.id`). The last value must be a string
    or an integer; anything missing, out of range or not scalar is a harness error."""
    bad = HarnessError("save %s: the answer has no scalar field '%s'" % (name, oneline(field, 80)))
    if not isinstance(field, str):
        raise bad
    cur = doc
    for segment in [field] if isinstance(doc, dict) and field in doc else field.split("."):
        if isinstance(cur, dict) and segment in cur:
            cur = cur[segment]
        elif isinstance(cur, list) and segment.isascii() and segment.isdigit() and len(segment) <= 9 and int(segment) < len(cur):
            cur = cur[int(segment)]
        else:
            raise bad
    if not (isinstance(cur, str) or is_int(cur)):
        raise bad
    return cur


def load_file(path):
    try:
        with open(path, "rb") as handle:
            raw = handle.read(MAX_BYTES + 1)
    except OSError as err:
        raise HarnessError("cannot read %s: %s" % (path, err)) from err
    if len(raw) > MAX_BYTES:
        raise HarnessError("%s is larger than %d bytes" % (path, MAX_BYTES))
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError as err:
        raise HarnessError("%s is not UTF-8" % path) from err
    doc = parse_json(text, path)
    if not isinstance(doc, dict):
        raise HarnessError("%s is not a JSON object" % path)
    return doc


def load_manifest(testdata):
    doc = load_file(os.path.join(testdata, "manifest.json"))
    if doc.get("version") != 1:
        raise HarnessError("manifest.json: version must be 1")
    names = doc.get("identities")
    if not isinstance(names, list) or not 1 <= len(names) <= 8 or not all(isinstance(n, str) and IDENT_RE.match(n) for n in names):
        raise HarnessError("manifest.json: identities must be 1-8 names")
    if not isinstance(doc.get("jobs"), dict):
        raise HarnessError("manifest.json: jobs must be an object")
    return doc


def load_scenario(testdata, name):
    if not NAME_RE.match(name):
        raise HarnessError("bad scenario name '%s'" % name)
    doc = load_file(os.path.join(testdata, "scenarios", name + ".json"))
    if doc.get("name") != name:
        raise HarnessError("scenario file %s.json names '%s'" % (name, doc.get("name")))
    if not isinstance(doc.get("steps"), list):
        raise HarnessError("scenario %s: steps must be a list" % name)
    return doc


def scenario_names(testdata):
    try:
        files = sorted(os.listdir(os.path.join(testdata, "scenarios")))
    except OSError as err:
        raise HarnessError("cannot list the scenarios: %s" % err) from err
    return [f[: -len(".json")] for f in files if f.endswith(".json")]


def reset_statements(manifest):
    tables = manifest.get("reset_tables")
    if tables is None:
        return []
    if not isinstance(tables, list) or not 1 <= len(tables) <= 16:
        raise HarnessError("manifest.json: reset_tables must hold 1-16 names")
    for table in tables:
        if not isinstance(table, str) or not TABLE_RE.match(table):
            raise HarnessError("manifest.json: bad reset_tables entry '%s'" % oneline(table, 80))
    return ["BEGIN"] + ["DELETE FROM %s" % t for t in tables] + ["COMMIT"]


def email_of(ident, scenario, run_id):
    # fakeaccess accepts only ^[a-z][a-z0-9-]{0,15}@example.test$, so the address is a short readable prefix of the identity plus
    # eight hex digits of a digest of (identity, scenario, run id): unique per file and run, stable within one.
    digest = hashlib.sha256(("%s\n%s\n%s" % (ident, scenario, run_id)).encode()).hexdigest()[:8]
    prefix = re.sub(r"[^a-z0-9]+", "-", ident.lower())[:6].strip("-") or "u"
    email = "%s-%s@example.test" % (prefix, digest)
    if not EMAIL_RE.match(email):
        raise HarnessError("identity address '%s' is not a harness address" % oneline(email, 120))
    return email


class Runner:
    """One scenario run: the saved values, the resolved placeholders and the verb calls."""

    def __init__(self, manifest, scenario, run_id, calls_dir, verb_cmd):
        self.manifest = manifest
        self.scenario = scenario
        self.name = scenario["name"]
        self.run_id = run_id
        self.calls_dir = calls_dir
        self.verb_cmd = verb_cmd
        self.saved = {}
        self.dests = {}
        self.uids = {}
        self.tmp_n = 0
        self.timeout = int(os.environ.get("ACCEPT_VERB_TIMEOUT", "900"))

    # ---- verbs ----

    def verb(self, name, *args):
        start = time.monotonic()
        log("verb=%s start" % name)
        try:
            # Its own session, so a timeout kills the verb's docker/curl children too, not only the shell.
            proc = subprocess.Popen(
                [self.verb_cmd, "verb", name, *args],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                start_new_session=True,
            )
            try:
                stdout, stderr = proc.communicate(timeout=self.timeout)
            except subprocess.TimeoutExpired:
                try:
                    os.killpg(proc.pid, signal.SIGKILL)
                except OSError:
                    pass
                proc.communicate()
                raise
        except (OSError, subprocess.TimeoutExpired) as err:
            log("verb=%s end rc=none dur=%ds err=%s" % (name, time.monotonic() - start, oneline(err)))
            raise HarnessError("verb %s did not run: %s" % (name, oneline(err))) from err
        dur = int(time.monotonic() - start)
        out = stdout[:MAX_OUT].decode("utf-8", "replace")
        err = mask(stderr[-20000:].decode("utf-8", "replace"))[-600:]  # mask first, then cut: a secret never straddles the cut
        if proc.returncode != 0:
            log("verb=%s end rc=%d dur=%ds err=%s" % (name, proc.returncode, dur, oneline(err)))
            raise HarnessError("verb %s failed rc=%d: %s" % (name, proc.returncode, oneline(err, 200)))
        log("verb=%s end rc=0 dur=%ds" % (name, dur))
        return out

    # ---- placeholders ----

    def lookup(self, token):
        if token.startswith("at:"):
            return self.at(token[3:])
        if token.startswith("email:"):
            ident = token[6:]
            if ident not in self.manifest["identities"]:
                raise HarnessError("placeholder {{%s}}: '%s' is not a manifest identity" % (token, ident))
            return email_of(ident, self.name, self.run_id)
        if token.startswith("uid:"):
            ident = token[4:]
            if ident not in self.manifest["identities"]:
                raise HarnessError("placeholder {{%s}}: '%s' is not a manifest identity" % (token, ident))
            if ident not in self.uids:
                out = self.verb("uid", email_of(ident, self.name, self.run_id)).strip()
                if not out.isdigit():
                    raise HarnessError("verb uid returned '%s'" % oneline(out, 40))
                self.uids[ident] = int(out)
            return self.uids[ident]
        if token.startswith(("dest:", "hub:")):
            kind, _, save = token.partition(":")
            if save not in self.dests:
                raise HarnessError("placeholder {{%s}}: no destination step saved '%s'" % (token, save))
            return self.dests[save]["local" if kind == "dest" else "hub"]
        if token in self.saved:
            return self.saved[token]
        raise HarnessError("unresolved placeholder {{%s}}" % token)

    @staticmethod
    def at(spec):
        match = AT_RE.match(spec)
        if not match:
            raise HarnessError("bad {{at:%s}} placeholder" % spec)
        zone, day, hour = match.groups()
        try:
            naive = datetime.datetime.strptime("%s %s" % (day, hour), "%Y-%m-%d %H")
            tz = zoneinfo.ZoneInfo(zone)
            local = naive.replace(tzinfo=tz)
            later = naive.replace(tzinfo=tz, fold=1)
        except (ValueError, zoneinfo.ZoneInfoNotFoundError, OSError) as err:
            raise HarnessError("bad {{at:%s}} placeholder: %s" % (spec, oneline(err, 100))) from err
        utc = local.astimezone(datetime.timezone.utc)
        if utc.astimezone(tz).replace(tzinfo=None) != naive:
            raise HarnessError("{{at:%s}}: that local hour does not exist (DST gap)" % spec)
        if later.utcoffset() != local.utcoffset():
            raise HarnessError("{{at:%s}}: that local hour happens twice (DST overlap)" % spec)
        return utc.strftime("%Y-%m-%dT%H:%M:%SZ")

    def text(self, value):
        """A string with every placeholder substituted as text."""
        if not isinstance(value, str):
            raise HarnessError("expected a string, got %s" % type(value).__name__)
        done = PLACEHOLDER_RE.sub(lambda m: str(self.lookup(m.group(1))), value)
        if "{{" in done or "}}" in done:
            raise HarnessError("unresolved placeholder in '%s'" % oneline(value, 80))
        return done

    def resolve(self, value):
        """A JSON value with placeholders resolved; a string that is entirely one integer placeholder becomes a number."""
        if isinstance(value, str):
            whole = WHOLE_RE.match(value)
            if whole:
                found = self.lookup(whole.group(1))
                if is_int(found):
                    return found
                return str(found)
            return self.text(value)
        if isinstance(value, list):
            return [self.resolve(item) for item in value]
        if isinstance(value, dict):
            return {key: self.resolve(item) for key, item in value.items()}
        return value

    # ---- steps ----

    def run(self):
        self.verb("scenario_start", self.name)
        for step in self.scenario["steps"]:
            if not isinstance(step, dict):
                raise HarnessError("scenario %s: a step is not an object" % self.name)
            op = step.get("op")
            handler = getattr(self, "op_" + str(op), None) if op in ("call", "ntfy_setup", "destination", "run_job", "expect") else None
            if handler is None:
                raise HarnessError("scenario %s: unknown op '%s'" % (self.name, oneline(op, 40)))
            handler(step)

    def email(self, step):
        ident = step.get("as")
        if ident not in self.manifest["identities"]:
            raise HarnessError("scenario %s: '%s' is not a manifest identity" % (self.name, oneline(ident, 40)))
        return email_of(ident, self.name, self.run_id)

    def write_body(self, step):
        if "body" in step and "body_file" in step:
            raise HarnessError("a call has both body and body_file")
        if "body" in step:
            data = json.dumps(self.resolve(step["body"]), allow_nan=False)
        elif "body_file" in step:
            stem = step["body_file"]
            if not isinstance(stem, str) or not NAME_RE.match(stem):
                raise HarnessError("bad body_file '%s'" % oneline(stem, 40))
            with open(os.path.join(self.calls_dir, stem + ".json"), "rb") as handle:
                data = handle.read(MAX_BYTES).decode("utf-8")
        else:
            return None
        self.tmp_n += 1
        path = os.path.join(os.environ.get("ACCEPT_TMP_DIR") or os.environ.get("TMPDIR") or "/tmp", "interp-%d-%d.json" % (os.getpid(), self.tmp_n))
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(data)
        return path

    def op_call(self, step):
        email = self.email(step)
        method = step.get("method")
        if method not in METHODS:
            raise HarnessError("bad call method '%s'" % oneline(method, 20))
        path = self.text(step.get("path"))
        body_path = self.write_body(step)
        args = [email, method, path] + ([body_path] if body_path else [])
        try:
            out = self.verb("call", *args)
        finally:
            if body_path:
                try:
                    os.unlink(body_path)
                except OSError:
                    pass
        head, _, body = out.partition("\n")
        match = re.match(r"^HTTP (\d{3})$", head)
        if not match:
            raise HarnessError("verb call returned no status line")
        code = int(match.group(1))
        want = step.get("status")
        if want is not None and not is_int(want):
            raise HarnessError("call status must be an integer, got '%s'" % oneline(want, 40))
        if want is not None:
            if code != want:
                raise HarnessError("call as %s %s %s answered %d, want %s" % (step["as"], method, path, code, want))
        elif not 200 <= code < 300:
            raise HarnessError("call as %s %s %s answered %d" % (step["as"], method, path, code))
        for name, field in (step.get("save") or {}).items():
            doc = parse_json(body, "the answer of %s %s" % (method, path))
            self.saved[name] = save_value(doc, field, name)

    def op_ntfy_setup(self, step):
        self.verb("ntfy_setup", self.email(step), step["as"])

    def op_destination(self, step):
        save = step.get("save")
        out = self.verb("destination", self.email(step), str(step.get("kind")), str(step.get("label")), str(save))
        found = dict(line.split("=", 1) for line in out.splitlines() if "=" in line)
        if not found.get("local", "").isdigit() or not found.get("hub", "").isdigit():
            raise HarnessError("verb destination returned no local and hub ids")
        self.dests[save] = {"local": int(found["local"]), "hub": int(found["hub"])}

    def op_run_job(self, step):
        job = step.get("job")
        jobs = self.manifest["jobs"]
        if job not in jobs or not isinstance(jobs[job], dict):
            raise HarnessError("run_job: '%s' is not declared in manifest.jobs" % oneline(job, 40))
        args = [job, self.text(step.get("at"))]
        if jobs[job].get("settle_ignore_scheduled") is True:
            args.append("--ignore-scheduled")
        self.verb("run_job", *args)

    def op_expect(self, step):
        exp_id = step.get("id")
        if not isinstance(exp_id, str):
            raise HarnessError("scenario %s: an expect has no id" % self.name)
        if "key" in step:
            self.expect_key(exp_id, step)
        elif "absent" in step:
            self.expect_absent(exp_id, step)
        elif "sink" in step:
            self.expect_sink(exp_id, step)
        elif "runs" in step:
            self.expect_runs(exp_id, step)
        else:
            raise HarnessError("expect %s has no key, absent, sink or runs" % exp_id)

    def read_message(self, key):
        out = self.verb("deliveries", key)
        lines = [line for line in out.splitlines() if line]
        if lines == ["absent"]:
            return None, []
        channel = ""
        rows = []
        for line in lines:
            if line.startswith("channel="):
                channel = line[len("channel="):]
            elif "=" in line:
                rows.append(line)
            else:
                raise HarnessError("verb deliveries returned an unreadable line")
        if not channel:
            raise HarnessError("verb deliveries returned no channel")
        return channel, sorted(rows)

    def expect_key(self, exp_id, step):
        key = self.text(step["key"])
        if not isinstance(step.get("deliveries"), list):
            raise HarnessError("expect %s: deliveries must be a list (an empty list means none)" % exp_id)
        want = sorted("%s=%s" % (self.text(d["destination"]), d["state"]) for d in step["deliveries"])
        channel, got = self.read_message(key)
        shown_want = "channel=%s deliveries=[%s]" % (step.get("channel", "any"), ", ".join(want))
        if channel is None:
            raise Mismatch(self.name, exp_id, shown_want, "no message for %s" % key)
        shown_got = "channel=%s deliveries=[%s]" % (channel, ", ".join(got))
        if got != want or ("channel" in step and step["channel"] != channel):
            raise Mismatch(self.name, exp_id, shown_want, shown_got)

    def expect_absent(self, exp_id, step):
        key = self.text(step["absent"])
        channel, got = self.read_message(key)
        if channel is not None:
            raise Mismatch(self.name, exp_id, "no message for %s" % key, "a message on channel=%s deliveries=[%s]" % (channel, ", ".join(got)))

    def expect_sink(self, exp_id, step):
        spec = step["sink"]
        save = spec.get("dest")
        if save not in self.dests:
            raise HarnessError("expect %s: no destination step saved '%s'" % (exp_id, oneline(save, 40)))
        doc = parse_json(self.verb("records", save), "the recorder answer")
        records = doc.get("records") if isinstance(doc, dict) else None
        if not isinstance(records, list):
            raise HarnessError("the recorder answer has no records list")
        want_min = spec.get("min", 1)
        if not is_int(want_min):
            raise HarnessError("expect %s: sink.min must be an integer" % exp_id)
        needle = self.text(spec["body_contains"]) if "body_contains" in spec else None
        bodies = [r.get("body", "") if isinstance(r, dict) else "" for r in records]
        lacking = 0 if needle is None else sum(1 for b in bodies if not isinstance(b, str) or needle not in b)
        if len(bodies) < want_min or lacking:
            want = "at least %d record(s)%s" % (want_min, "" if needle is None else " each containing '%s'" % needle)
            raise Mismatch(self.name, exp_id, want, "%d record(s), %d without it" % (len(bodies), lacking))

    def expect_runs(self, exp_id, step):
        spec = step["runs"]
        out = self.verb("runs", spec["job"]).strip()
        if not out.isdigit():
            raise HarnessError("verb runs returned '%s'" % oneline(out, 40))
        if not is_int(spec["count"]):
            raise HarnessError("expect %s: runs.count must be an integer" % exp_id)
        if int(out) != spec["count"]:
            raise Mismatch(self.name, exp_id, "%s ok runs of %s" % (spec["count"], spec["job"]), "%s" % out)


def verb_command():
    if os.environ.get("ACCEPT_TESTING") == "1" and os.environ.get("ACCEPT_VERB_CMD"):
        return os.environ["ACCEPT_VERB_CMD"]
    return os.path.join(os.path.dirname(os.path.abspath(__file__)), "accept-run.sh")


def cmd_run(args):
    manifest = load_manifest(args.testdata)
    scenario = load_scenario(args.testdata, args.scenario)
    if not re.match(r"^[a-z0-9][a-z0-9_-]{0,40}$", args.run_id):
        raise HarnessError("bad run id")
    calls_dir = os.path.join(os.path.dirname(os.path.abspath(args.testdata)), "calls")
    runner = Runner(manifest, scenario, args.run_id, calls_dir, verb_command())
    try:
        runner.run()
    except Mismatch as miss:
        print(miss.line, flush=True)
        return 3
    return 0


def cmd_list(args):
    manifest = load_manifest(args.testdata)
    names = scenario_names(args.testdata)
    if args.trivial:
        trivial = manifest.get("trivial")
        if trivial not in names:
            raise HarnessError("manifest.json: trivial '%s' is not a scenario" % oneline(trivial, 40))
        if load_scenario(args.testdata, trivial).get("expect_mismatch") is not None:
            raise HarnessError("manifest.json: trivial '%s' is a control, it must be a real scenario" % oneline(trivial, 40))
        names = [trivial]
    elif args.scenario:
        if args.scenario not in names:
            raise HarnessError("no scenario '%s' in %s" % (oneline(args.scenario, 40), args.testdata))
        names = [args.scenario]
    scenarios, controls = [], []
    for name in names:
        doc = load_scenario(args.testdata, name)
        mismatch = doc.get("expect_mismatch")
        if mismatch is None:
            scenarios.append("scenario %s" % name)
        elif isinstance(mismatch, str) and re.match(r"^[a-z][a-z0-9-]{0,47}$", mismatch):
            controls.append("control %s %s" % (name, mismatch))
        else:
            raise HarnessError("scenario %s: bad expect_mismatch" % name)
    print("\n".join(scenarios + controls))
    return 0


def cmd_emails(args):
    manifest = load_manifest(args.testdata)
    load_scenario(args.testdata, args.scenario)
    for ident in manifest["identities"]:
        print("%s %s" % (ident, email_of(ident, args.scenario, args.run_id)))
    return 0


def cmd_reset_sql(args):
    for statement in reset_statements(load_manifest(args.testdata)):
        print(statement)
    return 0


def main(argv):
    parser = argparse.ArgumentParser(prog="interp.py")
    sub = parser.add_subparsers(dest="cmd", required=True)
    for name in ("run", "list", "emails", "reset-sql"):
        one = sub.add_parser(name)
        one.add_argument("--testdata", required=True)
        if name in ("run", "emails"):
            one.add_argument("--scenario", required=True)
            one.add_argument("--run-id", required=True)
        if name == "list":
            one.add_argument("--scenario", default="")
            one.add_argument("--trivial", action="store_true")
    args = parser.parse_args(argv)
    handlers = {"run": cmd_run, "list": cmd_list, "emails": cmd_emails, "reset-sql": cmd_reset_sql}
    try:
        return handlers[args.cmd](args)
    except (HarnessError, KeyError, TypeError, AttributeError, OSError, ValueError) as err:
        # A missing or mistyped key in a file is a bad input (rc 2), never a traceback and never a mismatch.
        print("interp: %s: %s" % (type(err).__name__, oneline(err, 400)), file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
