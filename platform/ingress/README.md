# platform/ingress/

The front door of the app host: any name under the home domain reaches Traefik on the Pi through one wildcard
Cloudflare Tunnel route, behind one wildcard Cloudflare Access app (its Allow policy includes the Access Group
managed with `make host-access-user`, one-time PIN plus Google, see "Google sign-in"). Everything
here is **run by you**; Claude never touches the live host or the Cloudflare account.

## What is here

| File | Role |
|---|---|
| `compose.yaml` | The Compose project `platform-ingress`: two connector services (`cloudflared-blue` and `cloudflared-green`, the self-updating supervisor image, one running at a time and the other idle), `traefik` (routes from files only, no Docker access) and `down-page`. Every connector reads its token from a host file. No published ports. Traefik is configured by `TRAEFIK_*` environment variables only; its healthcheck is `traefik healthcheck`. |
| `dynamic.yml` | Traefik file-provider config: the `/_jobs` deny router, the lowest-priority catch-all and the `errors` middleware. |
| `down-page/index.html` | The static "this app is down or does not exist" page. |
| `jobs-paths.table` | The `/_jobs` path variants the tests probe. |
| `env.example` | Placeholder for the host-side `/etc/platform/ingress.env`. |
| `access.env.example` | Placeholder for the host-side `/etc/platform/access.env`. |
| `test_*.sh` | Offline tests of the files above (`make test`); they read the YAML with `../lib/yaml-subset.sh`. |

`test_traefik_dynamic.sh` runs the pinned Traefik for real and needs docker, so it skips (exit 0, loud notice) on a
host without it, as in CI. For the pre-merge run on a docker host use `REQUIRE_DOCKER=1 platform/ingress/test_traefik_dynamic.sh`:
a missing docker, daemon or socket then fails instead of skipping. Traefik there gets no Docker socket at all: routes
come from `app-<app>.yml` files written after it starts, which also proves the file watcher picks them up.

The installer `platform/host/install-ingress.sh` embeds the three payload files; edit the source file and run
`make embed` (`make lint` fails on drift).

## Setup checklist

Order matters: the Access app must exist before the route, so the name is never public even for a moment.

### 1. Cloudflare dashboard (you, in this order)

1. **Access app first.** Zero Trust, Access, Applications: add a self-hosted application for the wildcard
   hostname `*.<your domain>`. Policy: Allow, include selector **Access rule groups** (the sign-in list, managed with
   `make host-access-user`, see "Managing who can sign in (Access Group)" below), login method one-time PIN plus Google, see "Google sign-in".
   The list lives only in Cloudflare, never in this repo. (On a first setup, start with the group selector once the
   group exists; until then an inline Emails selector is the stopgap the migration section replaces.)
2. **Tunnel route.** Create (or open) the remotely managed tunnel and add a public hostname route for
   `*.<your domain>`: Service type **HTTP**, URL `traefik:80` (the Compose service name and the container's
   entrypoint port), **HTTP Host Header override left empty**. Never an IP address.
3. **DNS.** A proxied `*` CNAME to the tunnel (the tunnel's own hostname, shown in the dashboard) if the dashboard did not create it.
4. Copy the tunnel token from the tunnel's page; you paste it into a host file below. It never goes in a chat,
   a tracked file or a command line.

**Reserved names.** A DNS label that already has its own explicit record (for example the apex, `www`, or any name
you created by hand) is not covered by the wildcard, so it cannot be used as a `platform.app` value. If a specific
hostname Access app overrides the wildcard, test it live before relying on it.

### 2. Host-side files (you, on the Pi)

| Path | Owner / mode | Content |
|---|---|---|
| `/etc/platform/cloudflared.token` | `root:64321`, `0640` | the tunnel token (one line) |
| `/etc/platform/ingress.env` | `root`, not group or world writable (`0644`) | `PLATFORM_DOMAIN=<your domain>` (lowercase DNS name) |
| `/etc/platform/cloudflared.webhook` | `65532:65532`, `0600` | the alert webhook the supervisor connectors use; provisioned by you, only verified by the installer (never written or printed) |
| `/var/lib/cloudflared-supervisor-{blue,green}` | `65532:65532`, `0755` | one state directory per colour, created by the installer; its `status` file is `0644`, readable without sudo |

#### Host files you create by hand

`/etc/platform/access.env` (root-owned, `0644`, not group or world writable) holds the Cloudflare Access settings
`platform deploy` hands to every app. It needs two values from the Zero Trust dashboard:

- `ACCESS_TEAM_DOMAIN=<team>.cloudflareaccess.com`: the team domain (Zero Trust, Settings, Custom Pages).
- `ACCESS_AUD=<64 hex characters>`: the Application Audience tag (Zero Trust, Access, Applications, the wildcard app,
  Overview).

**Preferred: let `make host-access-env` write it.** Keep the two values once as GitHub environment variables on the
`production` environment (they are identifiers, not credentials, but this repo is public, so never commit them). From
the repo, logged in with `gh`, `gh variable set ACCESS_TEAM_DOMAIN --env production` and the same for `ACCESS_AUD` each
prompt for the value, so it never lands in your shell history. Then, for any host, new or rebuilt:

```
make host-access-env HOST=<alias>
```

It reads the variables (or `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` from your environment when both are set), validates them
with the rules below, writes the file over ssh with sudo (temp file, `root:root`, `0644`, one `mv`), re-reads it, and
never prints a value. A repeat reports `already`; a file with different content is replaced only with `ARGS="--force"`;
`ARGS="--check"` only compares. It is deliberately a command you run, not a CI step: CI reaches the host only as the
restricted `deploy` login, and this file must stay unwritable by it because it decides how Access identities are checked.

**Admin portal file.** The same command also writes `/etc/platform/admin-access.env` (same owner, mode and two keys) when
`ACCESS_ADMIN_AUD` has a source: the environment (alongside `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD`) or a `production`
environment variable of that name (`gh variable set ACCESS_ADMIN_AUD --env production`). The same key `ACCESS_AUD`
carries a different aud in each file: the wildcard app's in `access.env`, the admin app's in `admin-access.env`, and the
command refuses an admin aud equal to the wildcard one. With no admin source it prints a `skipped:` notice and leaves
the wildcard file's behaviour unchanged. Each file is compared, written and `--check`ed or `--force`d on its own.

By hand (the fallback, same result): copy `access.env.example`, fill in the two values and

```
sudo tee /etc/platform/access.env >/dev/null
sudo chown root:root /etc/platform/access.env
sudo chmod 0644 /etc/platform/access.env
```

(paste the two lines, Enter, Ctrl-D). Both values are account-specific: never commit them. A deploy refuses to start
when the file is missing, a symlink, group or world writable, or holds a malformed value, and its log names the key and
the file, never the value. `make host-ingress ... ARGS="verify"` checks the file too. The single `ACCESS_AUD` fits only
apps whose Access scope is `access` absent or `family`; a `public` or `restricted` app needs a later template or a
per-app audience.

The ingress installer also needs the `deploy` group (run `make host-deploy-user` first): the
`/opt/platform/ingress/dynamic` directory is `root:deploy` mode `1775` (sticky, group-writable), so `platform deploy`
writes only its own `app-<app>.yml` route files there and cannot replace or delete root's `dynamic.yml`. `verify` and
`verify --live` prove this as the `deploy` user.

**Trust boundary.** The `deploy` identity (CI's restricted login) can author any `*.yml` in that directory, including a
router with a high `priority` that would shadow the `/_jobs` deny or an Access-gated route; the sticky bit protects only
root's `dynamic.yml`. The guard is `install-ingress.sh verify` (and `status`): it fails on any file other than
`dynamic.yml` that is not named `app-<valid-name>.yml` or whose lines are not exactly what `platform deploy` renders
(that app's own router and service, no `priority`, `middlewares` or other key). Run it after any deploy-identity change.
The two platform route files are the only other names admitted: `status.yml` (status page) and `admin.yml` (admin
portal, written by `install-admin.sh`). Each passes only as a root-owned `0644` regular file (no symlink) whose whole body
equals its embedded template rendered for the host's domain; any other body, owner, or name, or a body swapped between the
two files, fails `verify`. A dynamic directory without `admin.yml` verifies as before (rollback).

The `install-ingress` `INSTALLER_STAMP` changes with the admin exception, so hosts rerun `make host-ingress` before
`make host-admin`. Until `make host-ingress` runs, the deploy gate (`check-installer-stamps.sh`) blocks every app deploy,
whether or not the admin portal is installed.

The token group is created by you, once, at the fixed gid `64321` (it must equal `group_add` of every connector service,
`cloudflared-blue` and `cloudflared-green`, in `compose.yaml`). It must have **no members**, be **no
account's primary group** and **not be the Docker socket's group**. The installer only verifies this, fail-closed, and prints the commands when something is missing:

```
sudo groupadd --gid 64321 cloudflared-token
sudo install -d -m 0755 -o root -g root /etc/platform
sudo install -m 0640 -o root -g 64321 /dev/null /etc/platform/cloudflared.token
sudo tee /etc/platform/cloudflared.token >/dev/null
echo 'PLATFORM_DOMAIN=<your-domain>' | sudo tee /etc/platform/ingress.env >/dev/null
sudo chmod 0644 /etc/platform/ingress.env
```

(paste the token, Enter, Ctrl-D, for the `tee` of the token file). The stack installs under
`/opt/platform/ingress` and creates the `platform` network (bridge, IPv6 off) if absent. An upgrade from the earlier
socket-proxy layout is automatic: the installer removes the socket-proxy container, the `ingress-proxy` network and
`docker-gid.env`, logs each removal, and `verify` fails while any of them remains. If container DNS goes to a
LAN resolver, list it in `/etc/platform/egress-allow.cidrs` (see `platform/host/README.md`).
Install order for a first app that declares volumes or routes: `make host-deploy-user`, then `make host-jobs`, then
`make host-ingress`, before its first deploy.

### 3. Install and verify

```
make host-ingress HOST=<alias> ARGS="install"
make host-ingress HOST=<alias> ARGS="verify"
make host-ingress HOST=<alias> ARGS="verify --live"
make host-verify-ingress HOST=<alias> ARGS="--domain <your domain>"
```

- `make host-ingress ... ARGS="verify"` runs the on-host checks (files, ownership, container health, no published
  ports, no token in a container's env or command line, DNS). `ARGS="verify --live"` adds routing probes with
  disposable containers (it always cleans them up); `--live --hold` also waits for one real browser login through
  the tunnel.
- `make host-verify-ingress` is the public check, run from your machine: it requests a random unused name like a
  stranger and passes only when the Access login wall is seen. Open, unreachable and unconfirmed each fail with a
  distinct message. `PLATFORM_DOMAIN` in the environment can replace `--domain`. It also asserts `admin.<domain>` is
  gated, so it fails on a host where the admin portal is not installed (never installed, or rolled back); the check
  stays strict by design.

## Managing who can sign in (Access Group)

The wildcard Access app's Allow policy includes one Cloudflare **Access Group** that holds the sign-in emails. The
`access-user` tool (`platform/access`) adds, removes and lists them, replacing hand edits in the dashboard, and keeps an
audit log on the host. Do these by hand, in this order; each step is yours to run (Claude never touches the live host
or the Cloudflare account). `<alias>` is the host alias, and every value below is a placeholder.

1. Create the dedicated system group on the host, at the fixed gid `64325`. It has no members, is no account's primary
   group, and is never 64321-64324 (the CI deploy runner holds 64323 and 64324):
   `sudo groupadd --gid 64325 platform-access`
2. Create the state directory (`/var/lib/platform/access`, with the audit log and lock; needs no token):
   `make host-access-user HOST=<alias> ARGS="init"`
3. Create the group and seed it with every email from the current inline Emails policy. The dashboard has no page to
   create an Access Group (the "Access rule groups" selector in a policy only picks existing ones), so create it
   through the API. First create the token (see "The token" below) and find your account id (the 32-character hex string
   in the dashboard URL). In zsh, read the token without echo or history, then create the group with one
   `{"email":{"email":"<address>"}}` entry per email:

   ```
   read -rs "CF_TOKEN?Token: "
   printf 'Authorization: Bearer %s\n' "$CF_TOKEN" | curl -sS -X POST -H @- -H "Content-Type: application/json" \
     "https://api.cloudflare.com/client/v4/accounts/<account id>/access/groups" \
     --data '{"name":"platform-access","include":[{"email":{"email":"<address>"}}]}'
   ```

   The `id` field of the response's `result` object is the group id that `group.env` needs below. Never paste the token anywhere else.
4. Create the token directory and its two files. The directory is `root:platform-access` `0750`; `token` and
   `group.env` are `0640`. Pre-create each file empty, then fill it with `tee`, so the token is never world-readable
   and stays out of argv and shell history. First-time setup only: `install ... /dev/null` empties an existing file,
   so never re-run it on a file that already holds a value (rotation uses `tee` alone, below). Do not add yourself to
   `platform-access`; the tool reads these files as root through `sudo -n`:

   ```
   sudo install -d -m 0750 -o root -g platform-access /etc/platform/access-token
   sudo install -m 0640 -o root -g platform-access /dev/null /etc/platform/access-token/token
   sudo tee /etc/platform/access-token/token >/dev/null
   sudo install -m 0640 -o root -g platform-access /dev/null /etc/platform/access-token/group.env
   sudo tee /etc/platform/access-token/group.env >/dev/null
   ```

   Paste the token (one line, Enter, Ctrl-D) for the first `tee`. For the second, paste two lines, no quotes
   or spaces: `ACCESS_ACCOUNT_ID=<32 lowercase hex characters>` and `ACCESS_GROUP_ID=<lowercase group uuid>`.
   An optional third line, `ACCESS_ADMIN_GROUP_ID=<lowercase uuid of the Cloudflare admins group>`, must differ from
   `ACCESS_GROUP_ID`; only the admin portal requires it. The access tool works without it, and `--check` reports a
   FAIL if the line is present but invalid. Any other line in the file is also reported by `--check`.
5. Check the setup, read-only: `make host-access-user HOST=<alias> ARGS="--check"`
6. Compare the group with the inline list: `make host-access-user HOST=<alias> ARGS="ls"` must show the same emails.
7. Repoint the wildcard Allow policy to also include the group (Zero Trust, Access controls, Applications, the wildcard
   app, then open its Allow policy; it is usually a reusable policy under Access controls, Policies, shared by every app
   that uses it). ADD an include rule with the selector **Access rule groups** and pick the group, and keep the inline
   Emails rule in place until step 10; only do this once step 6 showed a non-empty group matching the inline list.
8. Run the public gate check: `make host-verify-ingress HOST=<alias> ARGS="--domain <your domain>"`
9. Sign in once as a listed member (positive: the app loads) and once as a non-member (negative: refused at the login wall).
10. Keep the inline emails until both sign-ins are confirmed, then remove them from the policy.

**The token.** An account-owned API token (Manage Account, Account API Tokens, custom token) scoped to the one account,
with only the permission `Access: Groups` (Cloudflare One / Zero Trust section) with both Read and Edit ticked (never
`Zero Trust` write), plus an optional client-IP filter and an expiry. This is enough for `--check`, `ls`, `add` and `rm`;
the broader `Access: Organizations, Identity Providers, and Groups` also works but grants more than the tool needs. Rotation means replacing the `token` file (`sudo tee` on the existing file keeps its
owner and mode), then `ARGS="--check"`.

### Usage

Run as `make host-access-user HOST=<alias> ARGS="<command>"`. The make target builds a static binary locally, streams
it to the host, runs it under `sudo -n` on your terminal and always removes it.

| Command | What it does | Notes |
|---|---|---|
| `ls` | Prints the email members of the group | Read-only |
| `add <email>` | Adds one email | Shows a preview and asks `[y/N]` |
| `rm <email>` | Removes every include email rule matching it | Asks `[y/N]`; refuses to empty the group |
| `init` | Creates the state directory, audit log and lock | Needs no token; safe to repeat |
| `--check` | Verifies host files, modes, group and API access | Read-only; rc 1 always prints `FAIL` lines |

`--yes` skips the prompt. With no terminal and no `--yes` the tool refuses, so a pipe or CI cannot change the group by
accident. Emails are trimmed and lowercased; non-email rules in the group are preserved untouched.

A stored email rule that is not a valid normalized email (for example one added by hand in the dashboard with odd
spacing or characters) is listed by `ls` but cannot be removed with `rm`, because `rm` validates its argument first, and
it still counts toward the "refuses to empty the group" guard. Remove such a rule only in the Cloudflare dashboard (Zero
Trust, Access, Groups).

The wrapper passes your local login to the tool as `--operator=<login>`; the audit log records it as the actor
(`cli:<login>`) when `sudo` did not set `SUDO_USER`. Before running, the host verifies the streamed binary's sha256 (a
mismatch exits `126` and nothing runs); each run uses its own directory under `/var/lib/platform/access-user-bin`, so
concurrent runs do not collide.

Exit codes of the tool:

| Code | Meaning |
|---|---|
| `0` | Success, no-op, or `--check` OK |
| `1` | `--check` found a problem |
| `2` | Usage error |
| `3` | Refused (invalid email, no terminal and no `--yes`, you declined, would empty the group, host files missing or loose, not root) or `stale` (the group changed between the preview and the write; nothing written, retry) |
| `4` | Error or busy, group unchanged (API error, unparseable response, lock timeout) |
| `5` | Write state unknown or not audited: `mismatch` (the re-read did not match) or `audit_failed` (written and verified, but the audit line is missing) |

Codes `124`, `126`, `127` and `255` are delivery failures (timeout, sudo or the remote shell, ssh), not tool results.
Codes `129`, `130` and `143` mean the tool was killed by a signal at the prompt, before any write.

Manual check: run `add` once interactively and confirm the `[y/N]` prompt appears and `n` changes nothing.

**Revocation.** Removing an email revokes access to every app, including the future admin portal, but only when the
person's current Access session expires (up to the session duration). The tool prints the same reminder after `rm`:

Their current Access session stays valid until it expires.

For an incident, revoke the user's session in the Cloudflare Zero Trust dashboard; the tool does not.

**Concurrency and rollback.** The tool serializes its own writers, but a dashboard edit made at the same moment can still
be overwritten, so avoid dashboard edits to the group. On `stale` or `busy` just rerun the command. Rollback is by
hand: before step 10, repoint the policy back to the kept inline list; after step 10, re-add the emails to an inline
Emails rule by hand (keep a copy of `ls` output). The token and `group.env` files can stay in place.

## Google sign-in

Google is an Access login method beside One-time PIN. Setup, by name only (no ids or team names belong here):

- A Google Cloud project holds an External OAuth client. The app stays in Testing mode and requests only the
  `openid`, email and profile scopes; never add another scope.
- Wire the client into Cloudflare Zero Trust as a Google login method, beside the existing one. One-time PIN stays as the
  fallback login.
- Redirect-URI gotcha: register the team name Cloudflare actually sends, read from the `redirect_uri_mismatch` details
  Google shows, not the one you expect.
- Policy gotcha (2026-11-24): the reusable policy must not carry a `Login Method: One-time PIN` Require rule, or Google
  logins get "That account does not have access".

The Access group is the only gate. Google test users are not required: an app in Testing that requests only the basic
identity scopes is exempt from the test-user list (verified live on 2026-12-13 with an account in the Access group and
not on the list, which signed in with no warning). Adding any Google scope brings back the test-user list, its cap of
100 users and the 7-day consent expiry. A person who signs in with Google but is not in the Access group is denied by
Access ("That account does not have access"). Re-verify the test-user exemption if an Access-group user reports a
Google consent block.

## Admin portal

One-time live setup, in this order so `admin.<domain>` is gated at every moment (the Access app exists before the route
does, and the ingress installer runs before the admin installer):

1. In the Cloudflare dashboard create the `admins` Access group listing admins by exact email. Only exact email include
   rules grant admin; other rule types are ignored.
2. Add its id as `ACCESS_ADMIN_GROUP_ID` to `group.env`; `make host-access-user HOST=<alias> ARGS="--check"` confirms it.
3. Create a self-hosted Access app for `admin.<domain>` whose Allow policy includes the `admins` group, never the member
   group, so a member-group edit cannot lock admins out.
4. Set the GitHub `production` variable `ACCESS_ADMIN_AUD` to that app's aud, then run
   `make host-access-env HOST=<alias>`.
5. `make host-ingress HOST=<alias> ARGS="install"`.
6. `make host-admin HOST=<alias> ARGS="install"`.
7. `make host-verify-ingress HOST=<alias> ARGS="--domain D"` and `make host-verify-egress HOST=<alias> ARGS="--probe"`.
8. Sign in once at `https://admin.<domain>/` and confirm the member list.

**Managing members in the browser.** The portal lists the member group and adds or removes people. Every change goes
through a separate confirm page; nothing is written until you press Confirm.

| Route | What it does |
|---|---|
| `GET /` | Member list, the Add form and a Remove button per member. |
| `POST /add`, `POST /rm` | Review: reads the group (no write) and shows the confirm page. |
| `POST /add/confirm`, `POST /rm/confirm` | Makes the change, then redirects to `/` with a result banner. |
| `GET /add`, `/rm`, `/add/confirm`, `/rm/confirm` | Landing after an expired sign-in re-submitted a form: redirects to `/` with the "sign-in expired" banner. |

- **Refused removals:** yourself, any platform admin, and the last member. Refusals and no-ops change nothing.
- **Group changed:** if the group changed between review and confirm, nothing is written; review again.
- **Admin check:** every change request re-reads the admins group fresh, so an admin removed from `admins` loses write
  access at once, not after the 60 s cache the list page uses.
- **Lock wait:** a change waits up to 2 seconds for the host change lock; if it is busy the banner says another change is
  in progress, so wait a few seconds and press the button again. A process restart rotates the result-token key, which
  invalidates any outstanding result banner (the list simply shows with no banner).
- **Audit actor:** each change and each refusal the portal decides is recorded as `portal:<email>` of the signed-in admin.
- **Result messages:** added, removed, already a member / not a member (nothing changed), refused, group changed,
  sign-in expired, request could not be processed. Alerts exist in add and remove variants: "another change is in
  progress" (busy), "couldn't reach Cloudflare" (error, nothing changed), "could not take the change lock" (nothing
  changed; run `make host-access-user HOST=<alias> ARGS="--check"`), and "added/removed, but the audit log could not be
  written" (the change was made; tell the operator so the record can be fixed).
- **"The change may or may not have been made":** Cloudflare did not confirm the write. Check the list before retrying.
- **Reload behaviour:** the "may or may not have been made" and the audit-failed alerts re-appear on reload for up to 10
  minutes. Following the Members or Cancel links (`/`) clears them. Other banners are removed from the URL after they
  are announced.
- **Removal is not instant:** a removed member keeps access until their current sign-in expires; to cut it off now use
  "Revoke user session" in the Cloudflare dashboard.
- **Recovery:** the CLI (`make host-access-user`) and the Cloudflare dashboard both still work when the portal is down or
  the token is missing; the portal shows a 503 naming the token problem and writes nothing.

**Operator checklist (real session; the first two items complete the install checks above).**

- [ ] After `make host-admin HOST=<alias> ARGS="install"` and `make host-verify-ingress`, sign in, add and remove a test
  address end to end, then confirm the banners, the audit line actor (`portal:<email>`) and
  `make host-access-user HOST=<alias> ARGS="ls"`.
- [ ] Let the admin session expire, submit a confirm form and record Cloudflare's real response (login redirect landing
  as GET, or 401/403) here and in the design doc's open question.
- [ ] Keyboard-only pass: Tab order, Enter on Review, Remove, Confirm and Cancel, focus on the heading after each
  redirect and on the input after an invalid email; then a screen-reader spot check of the result announcement.
- [ ] At 390px and 320px wide: no horizontal scroll, long emails wrap, every control at least 44px tall, in light and
  dark schemes.
- [ ] Confirm Traefik forwards the `Origin` the guard expects: a real add succeeds and the same form posted from another
  origin is refused.

What the checks prove: a challenge from `verify-ingress` proves only "gated", because the wildcard app also challenges this
name. The portal's own aud check proves the admin app is the one in front of it. The egress probe proves the portal can
reach `api.cloudflare.com:443`.

Install order: `install-admin.sh` places the route only after the container is healthy, so a first install that fails
earlier leaves no `admin.yml` (on an installed host a failed recreate keeps the old route).

**Rollback.** Delete `/opt/platform/ingress/dynamic/admin.yml` (the wildcard gate is unchanged) and optionally run
`docker compose -p platform-admin down`. After rollback `make host-verify-ingress` fails on the admin host by design: a
removed route means an unconfirmed admin host (`could not confirm`, rc 1), so expect that failure until the route is
reinstalled. To re-place a deleted route, rerun `make host-admin HOST=<alias> ARGS="install"`; it re-places `admin.yml`
(and, if the container was taken down, starts it again first).

**Lockout recovery.** Use the CLI (`make host-access-user`).

## Routing and label contract

- **Routing comes only from files.** Traefik reads `dynamic.yml` plus one `app-<app>.yml` per app from
  `/opt/platform/ingress/dynamic`, written by `platform deploy` (router `app-<name>`, rule Host(`<name>.<domain>`),
  entry point `web`, service `app-<name>` to the container's single port). Labels route nothing: an app with
  `traefik.*` labels but no route file answers the friendly 503.
- An app container carries exactly one label, `platform.app=<name>`, used by `platform ls` and scoping, not routing.
- **Apps must not carry `traefik.*` labels.** Defence in depth: they are inert now, but the deploy path still rejects
  any `traefik.*` or `platform.*` image label and validates `platform.app` as a lowercase DNS label
  (`platform/deploy/deploy.sh`, `inspect` phase), and its `docker run` sets the one label itself.
- **A stopped `app-<name>-old` keeps its label.** Labels are immutable, so during a deploy the old container, renamed
  `app-<name>-old` and stopped, still carries `platform.app=<name>`: `platform ls` shows the app `exited` from the swap until
  the commit removes it, and after an interrupted deploy until the next deploy removes or restores it. This is accepted.
- **`/_jobs` is denied** at the edge for every app (case-insensitive, and the normalised and encoded variants
  recorded in `dynamic.yml`); it never reaches the app. The jobs runner is reached another way.
- **502, 503 and 504 are replaced by the friendly page.** Any app response with one of these statuses gets the down
  page body with the status preserved, so templates must not rely on custom 502 to 504 bodies. An unknown app answers
  503 from Traefik (the catch-all). A stopped app answers 503 only because `platform deploy` renders a Traefik health
  check on the app's `health_path` into its route file: Traefik then drops the unhealthy server within a few seconds
  (interval 5s, timeout 3s) and answers 503, which Cloudflare passes through with the friendly body. Cloudflare
  replaces an origin 502 or 504 with its own error page (overriding that needs an Enterprise plan or a paid
  Custom Error Rule), so a stopped app with no `health_path`, and the first seconds after a crash, show Cloudflare's
  "Bad gateway" page instead. `install-ingress.sh verify` accepts only the health check lines `platform deploy`
  renders, with the path restricted to what `validate-app-yaml.sh` allows.
  - `health_path` therefore also gates routing: it must stay cheap, unauthenticated and answer 2xx or 3xx within 3s,
    because Traefik probes it every 5s and a failing or slow response drops the app to the down page until it recovers.
  - An app deployed before this change keeps its old route file, and a stopped one still shows Cloudflare's 502 page,
    until its next deploy.
  - Rollout order: CI runs the copy of `deploy.sh` installed by `make host-deploy-user`, so a merge changes nothing
    live until that runs. Run `make host-ingress ARGS="install"` (the guard that accepts the health check lines)
    before `make host-deploy-user`, otherwise a later `verify` fails on the new lines.

## Guarantee scope

The ingress stack publishes **no ports**; all inbound traffic arrives through the tunnel. Container-to-host
traffic (INPUT, not forwarded) is still out of scope, as in the egress guarantee (`platform/host/README.md`). The
Access gate is verified from outside by `make host-verify-ingress`; routing and the `/_jobs` denial by
`verify --live`.

**Environment exposure.** Traefik has no Docker API access of any kind, so it cannot read any container's
environment variables.

## Connector runbook (blue and green)

The stack defines two tunnel connectors, `cloudflared-blue` and `cloudflared-green`. They run the
self-updating supervisor image, each with its own state directory and metrics pair; exactly one runs at a time and the
other is the idle colour. The installer (`install-ingress.sh`) creates both state directories and verifies the webhook
file, but it never restarts or recreates a running connector: it starts `cloudflared-blue` only on a host where no
connector runs. Every cutover below is a manual command that names one service.

Placeholders: `<idle>` is the colour about to start, `<active>` the supervisor colour now serving, `<old>` the
previous colour, `<new>` the colour that just started, and `<colour>` is `blue`
or `green` inside a status path. In every command below the compose prefix is the installer's full project flags.

**Never use** a bare `up`, a `restart` of a stopped service, `--force-recreate`, `rm` or `down` while a connector
serves: each can start, recreate or remove a connector you did not name, and the tunnel drops. Never edit
`/opt/platform/ingress/compose.yaml` by hand either (`status` fails on payload drift): pin changes go through the repo
compose, `make embed`, merge and the installer.

Run the stronghold's `make cloudflared-probe` across a cutover or a pin bump, for example with
`ARGS="--count 120 --interval 1"` (or longer), and watch `make cloudflared-drift` as the second signal. Both are
stronghold targets (run from the stronghold checkout), not targets of this repo.

### Readiness gate

The new colour is ready only when its status file `/var/lib/cloudflared-supervisor-<colour>/status` shows `ready` of 4 or
more AND its `timestamp=` is younger than 3 x 60 s (a stale file left by an earlier run must not pass). The
`timestamp=` field is epoch seconds with a 3-digit fraction (for example `1764172800.123`), so strip the fraction and
compare against 180 with the host clock:

```
f=/var/lib/cloudflared-supervisor-<colour>/status
ts=$(sed -n 's/^timestamp=//p' "$f")
echo "ready=$(sed -n 's/^ready=//p' "$f") age=$(( $(date +%s) - ${ts%.*} ))"
```

Pass means `ready` is 4 or more and `age` is below 180. Repeat the command until it passes.

### Pin bump (every later image bump)

Change the idle colour's image pin in `platform/ingress/compose.yaml` in the repo, run `make embed`, merge, then run the
installer with `make host-ingress HOST=<alias> ARGS="install"` (it starts no connector while one runs). Then start the
idle colour, wait for the readiness gate on it, then stop the old one. The next bump targets the other colour.

```
sudo docker compose -p platform-ingress -f /opt/platform/ingress/compose.yaml --env-file /etc/platform/ingress.env up -d <idle>
```

Wait for the readiness gate on `<idle>`, then:

```
sudo docker compose -p platform-ingress -f /opt/platform/ingress/compose.yaml --env-file /etc/platform/ingress.env stop <old>
```

### Connector rollback

After a pin bump the previous colour keeps its old pin and its stopped container, so no recreate is needed. Start
`<old>`, wait for the readiness gate on it, then stop `<new>`:

```
sudo docker compose -p platform-ingress -f /opt/platform/ingress/compose.yaml --env-file /etc/platform/ingress.env up -d <old>
```

Wait for the readiness gate on `<old>`, then:

```
sudo docker compose -p platform-ingress -f /opt/platform/ingress/compose.yaml --env-file /etc/platform/ingress.env stop <new>
```

### Canary

Send a test alert through the running supervisor to prove the webhook path:

```
sudo docker compose -p platform-ingress -f /opt/platform/ingress/compose.yaml --env-file /etc/platform/ingress.env exec <active> /usr/local/bin/cloudflared-supervisor.sh --test-alert
```

## Rotating the tunnel token

Get the new token from the tunnel's page in the Cloudflare dashboard, then on the Pi overwrite
`/etc/platform/cloudflared.token` in place (keep owner `root:64321` and mode `0640`; `sudo tee` on the existing
file keeps both). A rotation never restarts the active connector: it runs the overlap onto the idle service. A connector
reads the token file when it starts, so a plain start of the stopped idle container picks up the new token with no
recreate. Start `<idle>`, wait for the readiness gate, then stop `<old>`:

```
sudo docker compose -p platform-ingress -f /opt/platform/ingress/compose.yaml --env-file /etc/platform/ingress.env up -d <idle>
```

Wait for the readiness gate on `<idle>`, then:

```
sudo docker compose -p platform-ingress -f /opt/platform/ingress/compose.yaml --env-file /etc/platform/ingress.env stop <old>
```

Then run `make host-ingress HOST=<alias> ARGS="verify"`. Revoke the old token in the dashboard.

## Rollback

1. Stop the stack on the Pi, one named service at a time (the containers are stopped, not removed; the `platform`
   network stays (it is external to the stack, IPv6 off, and apps join it later); no firewall rule is touched). Stop the
   connector that serves (`<active>`, one of the two connector services) first, then Traefik and the down page:
   ```
   sudo docker compose -p platform-ingress -f /opt/platform/ingress/compose.yaml --env-file /etc/platform/ingress.env stop <active>
   sudo docker compose -p platform-ingress -f /opt/platform/ingress/compose.yaml --env-file /etc/platform/ingress.env stop traefik
   sudo docker compose -p platform-ingress -f /opt/platform/ingress/compose.yaml --env-file /etc/platform/ingress.env stop down-page
   ```
2. In the Cloudflare dashboard remove the wildcard route and the `*` DNS record (and the Access app if you are
   retiring the domain). These two dashboard steps are documented only; they are not exercised by the acceptance
   run, which exercises only the stack-stop leg.

After step 1 the Pi runs no ingress containers and the firewall rules are unchanged.
