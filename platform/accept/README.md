# platform/accept/ - local acceptance harness

Dev machine only. It runs one app against a real notifications hub, with fake receivers, a chosen clock and fresh test people,
and checks what the hub delivered. CI runs only the mocked self-tests (`test_accept_*.sh`) and the manifest lint; nothing in
`make test`, `make test-changed`, `make lint` or any workflow starts the real stack.

    make accept APP=birthdays                      # every scenario, then every control
    make accept APP=birthdays SCENARIO=default     # one file
    make accept APP=birthdays TRIVIAL=1            # only the manifest's trivial scenario (dev smoke of the real path)

Needs docker, node and a clone of the notifications hub next to this repo (`../4irl-notifs`, or `ACCEPT_HUB_REPO`). Run it
memory-capped and send the output to a file; the full log also goes to `${ACCEPT_LOG_DIR:-${TMPDIR:-/tmp}}/accept-<app>-<UTC ts>.log`.
Other knobs: `ACCEPT_KEEP_STATE=1` keeps the run's state dir after teardown (to debug), `ACCEPT_SCENARIO_TIMEOUT` (1500 s) caps one
interpreter call, `ACCEPT_STATE_DIR` and `ACCEPT_PIN_FILE` move the state parent and the hub pin file, `ACCEPT_TMP_DIR` (default
`TMPDIR`, else `/tmp`) is where the interpreter writes its per-call scratch files.

## What a run starts

1. The hub, from the commit in `platform/accept/HUB_SHA`: a detached worktree of the hub clone at that commit, brought up with
   the hub's own `make harness-up` (delivery API, Postgres, Redis, ntfy, a fake Discord/webhook sink and its recorder), under a
   per-run project name. The hub's last stdout line (an 11-key JSON block) is parsed strictly.
2. The app's local stack on a private network: Postgres, Redis with the real ACL rules, fakeaccess (a stand-in for the identity
   gateway that mints tokens for named people), the app's real image under `PLATFORM_TEST_INSTANCE=1` and the real jobs runner
   with no schedules, all wired to the hub. Every container is memory-capped and carries the label `platform.accept=<run id>`;
   teardown removes everything by label, never from memory, and a leftover is reported (exit 2 on an otherwise green run).
3. Per scenario file: the app's tables named in `manifest.json` `reset_tables` are emptied (`DELETE FROM`, one transaction; never
   `TRUNCATE`, ids are never restarted, so idempotency keys never repeat on the shared hub and Redis), the manifest's identities
   are seeded as fresh people (`<identity prefix>-<8 hex of a digest of identity, scenario and run id>@example.test`, within
   the 16-character limit of the fake gateway), and `interp.py` runs the steps. The hub stack is kept between files.

The jobs runner needs a backup window file or it refuses every run: the harness writes a one-minute UTC window 12 hours away
from the time of the run's start (logged as `backup window ...`), so a run never overlaps it.

## Bumping the hub pin

`platform/accept/HUB_SHA` holds the 40-hex hub commit. To bump it: fast-forward the sibling clone's `main`, put the new full sha in
the file, run `make accept APP=birthdays TRIVIAL=1`, then the full run. The check refuses a pin that is missing from the clone or
whose Makefile has no `harness-up` target or whose tree has no `scripts/harness.mjs`.

## Manifest contract

Files live under `apps/<app>/testdata/accept/`: `manifest.json` and `scenarios/<name>.json`, strict JSON, at most 16384 bytes
each, validated by `platform/lint/check-accept-manifest.sh` (closed key sets: an unknown or missing key is an error).

`manifest.json`:

| Key | Shape |
| --- | ----- |
| `version` | the integer `1` |
| `identities` | 1-8 distinct names matching `^[a-z][a-z0-9]{0,15}$`; each is seeded as a fresh person per scenario |
| `jobs` | non-empty object: a job name declared in the app's `app.yaml` to `{}` or `{"settle_ignore_scheduled": true\|false}` |
| `trivial` | the name of an existing scenario (the `TRIVIAL=1` smoke) |
| `reset_tables` | optional, 1-16 table names matching `^[a-z_][a-z0-9_]{0,62}$`, emptied before each scenario |

`scenarios/<name>.json` (name `^[a-z][a-z0-9-]{0,31}$`, equal to the file stem): `name`, `description` (string),
`expect_mismatch` (`null`, or the id of one of the file's own `expect` steps) and `steps` (non-empty list of ops). Ops:

| Op | Keys (required, then optional) |
| -- | ------------------------------ |
| `call` | `op`, `as` (an identity), `method` (GET, POST, PUT, PATCH, DELETE), `path` (starts with `/api/`); optional `body` (object) or `body_file` (the stem of a tracked `apps/<app>/testdata/calls/<stem>.json`; never both), `status` (expected HTTP status, 100-599), `save` (name to response field map; a field is a key of the answer or a dotted path such as `batches.0.items.0.id`, each segment an object key or, on a list, a zero-based index; the last value must be a string or an integer, and a missing key, a bad or out-of-range index or a non-scalar value is a harness error, rc 2) |
| `ntfy_setup` | `op`, `as` |
| `destination` | `op`, `as`, `kind` (`discord` or `webhook`), `label` (1-50 chars), `save` (name) |
| `run_job` | `op`, `job` (a key of manifest `jobs`), `at` (non-empty string, normally a `{{at:...}}` placeholder) |
| `expect` | `op`, `id` (unique in the file, `^[a-z][a-z0-9-]{0,47}$`) and exactly one expectation kind, below |

Expectation kinds of `expect`: `key` (a non-empty string, the idempotency-key text to look up) with `deliveries` (a list of
`{destination, state}` strings; the hub's delivery set must equal it) and an optional `channel`; `absent` (a non-empty key
that must have no reminder); `sink` (`{dest, min?, body_contains?}`: `dest` is the `save` name of a `destination` step; its
fake receiver got at least `min` records, default 1, and every record holds `body_contains` when given); `runs` (`{job,
count}`: exactly `count` new ok runner history rows for `job`).

Placeholders in strings: `{{name}}` (a saved value), `{{uid:<identity>}}`, `{{email:<identity>}}`, `{{dest:<save>}}`,
`{{hub:<save>}}`, `{{at:<zone>:<date>:<HH>}}`. In destinations, `@recipient` and `@personal_<id|{{hub:name}}>` are the
only `@` forms besides `name@example.test` addresses; no string may hold a secret-looking value (`dak_`, a Discord webhook
URL, `Bearer `, a PEM header). The interpreter's header (`interp.py`) lists the verbs it drives. A string that is entirely
one placeholder resolving to an integer is sent as a JSON number. An unresolved placeholder, an unexpected call status or a failing verb is a harness error, never a mismatch.

A control is a scenario file with `expect_mismatch` set to the id of one of its own expectations: a deliberately broken variant
that must fail exactly there.

## Result codes

| Code | Meaning |
| ---- | ------- |
| 0 | every expectation met (a control: not allowed to end here) |
| 3 | an expectation mismatch: one line `EXPECTATION-MISMATCH: <scenario> <id>: <want> / <got>`, the scenario stops there |
| 2 | a harness error (stack not up, pin error, bad manifest, unresolved placeholder, unexpected call status, settle or drain timeout) |
| 1 | `accept-run.sh` summary failure: a scenario did not pass, or a control did not end in 3 on its declared id |

The last line of a run is `accept summary: scenarios=<p>/<n> controls=<p>/<m> hub_sha=<sha> app_image=<tag> log=<path>`.

## Failure hints

- Read the first `phase=<name> end rc=N` line with N != 0: it names the broken step; the lines around it carry the error text.
- `hub harness-up failed`: the first hub build is slow (the timeout is `ACCEPT_HUB_UP_TIMEOUT`, 900 s), node must be on the host
  and the hub worktree needs the dependencies its scripts import.
- `drain:` / `settle:` errors: a job run that did not end `ok` (the runner's history row is named), work still queued, a dead
  record, or a delivery that stays pending or scheduled. The runner acks a queued job before it writes its history row, so the
  drain waits for three consecutive quiet reads (empty queue, same row count).
- A leftover container, network, volume or image labelled `platform.accept=<run id>` means teardown could not remove it; the
  teardown lines say which call failed.

## What it proves and what it does not

The harness can prove, against the real hub and the real app and runner images: that a scan at a chosen instant creates the
reminders the person's settings (time zone, send hour, offsets) call for, that each reaches exactly the destinations the app
registered (the hub's delivery set equals the expected set, no extra and no missing one), that the fake receivers got the
message, and that a repeat scan does not send again. What `make accept APP=birthdays` checks today: seven scenarios (`default`,
`shared`, `zone`, `kind-webhook`, `own-topic`, `ntfy-off`, `date-override`) and eleven mutation controls (`<scenario>-ctl-<what>`),
one per assertion type, each of which must end in rc 3 on its declared id. The four routing scenarios use the kind-1 (Birthday)
rule, the default kind of a new date, because the app lets an owner file a date only under kind 1, 2 or a custom kind (kind 3,
Other, is reached only as a shared viewer's fallback). `{{email:<identity>}}` is a person's address, for the share call.
`no-resend` is the scan's recorded-outcome filter: `ReminderScan` skips any reminder already
in `reminders_sent`, so a repeat scan queues no second `send-reminder`; the runs count makes that observable because the hub
dedups by idempotency key and hides a resend from the delivery reads. The Redis `EnqueueUnique` window is a backstop this
scenario does not reach.

It does not prove: delivery to a real Discord, webhook or phone (the receivers are fakes), the public identity gateway or
hostnames, behaviour across real wall-clock time (the clock is the `now` of the queued job, not a changed system clock), load,
or the production deploy and its timers. Expectations name exact idempotency keys, so a message that should not exist under a
different key would not be noticed by an `absent` check. The full run is dev-only: there is no CI regression for it, and it has
to be run by hand after a change to the reminder path or to the hub pin.
