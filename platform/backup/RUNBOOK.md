# Backup and restore runbook

How the nightly backup is set up, and how to bring data back. `restore.sh` is the restore tool: it is run by hand as
root (`sudo /opt/platform/backup/restore.sh ...`) and shares one lock with `backup.sh`, so a restore waits (fails with
exit 1) while a backup runs.

## 1. R2 setup checklist

1. In the Cloudflare dashboard create **one** R2 bucket for backups.
2. Create an **Object Read & Write** API token scoped to that bucket only (no account-wide access).
3. Note the bucket's S3 endpoint, the token's access key id and secret. Alerts need no webhook here: they go through the notifs hub (see `README.md`, "Hub notice and heartbeat").
4. Write `/etc/platform/backup.env` yourself (the installer never writes it). Values are literal: write `KEY=value`
   with **no quotes** (the reader refuses a leading quote, a carriage return, an unknown key and a duplicate key):

   ```sh
   sudo install -m 0600 -o root -g root /dev/null /etc/platform/backup.env
   sudoedit /etc/platform/backup.env
   ```

   ```
   RESTIC_REPOSITORY=s3:https://<account-id>.r2.cloudflarestorage.com/<bucket>
   RESTIC_PASSWORD=<long random restic password>
   AWS_ACCESS_KEY_ID=<token access key id>
   AWS_SECRET_ACCESS_KEY=<token secret>
   AWS_DEFAULT_REGION=auto
   ```

   The reader refuses any other key (a leftover webhook line is refused with "remove this key").

5. Initialise the repository once (an explicit installer mode, never automatic): `make host-backup HOST=<alias>
   ARGS="init-repo"`.

**Store the restic password and the R2 credentials (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, the bucket
endpoint in `RESTIC_REPOSITORY`) offsite in your password manager.** Without the restic password the backups cannot
be restored, without the R2 credentials they cannot be read, and the copy in `backup.env` is lost together with the
host. The `backup.env` file itself is intentionally not in the backup.

## 2. Look at what exists

```sh
sudo /opt/platform/backup/restore.sh list
```

Prints the snapshots of host `platform`. Every restore takes `--snapshot <id>` (a hex id from the list) or defaults to
`latest`. `host-files` and `full` log the id and time they resolved before they change anything.

## 3. Restore one app's database (single-app recovery)

The restore goes into a **new** database, owned by the app's role, next to the live one. It never overwrites.

1. Restore into a new name. The database and role are the app name with `-` replaced by `_`, and the new name must stay
   within 31 characters, so use a short suffix such as `_r` for long names:

   ```sh
   sudo /opt/platform/backup/restore.sh app <app> --into <db>_restore
   ```

   It prints the row count per table.
2. Check the restored data (for example `sudo docker exec -i platform-data-postgres psql -U postgres -d <db>_restore`).
3. To swap it in: stop the app, then rename both databases in one go (connections to either must be closed first):

   ```sql
   ALTER DATABASE "<db>" RENAME TO "<db>_old";
   ALTER DATABASE "<db>_restore" RENAME TO "<db>";
   ```

   Start the app, and drop `<db>_old` once you are satisfied.

If an app's password files were lost, bring them back with `sudo /opt/platform/backup/restore.sh secrets <app>`
(it refuses when `<secrets root>/<app>/` or `<job-secrets root>/<app>/` already exists; owner becomes the current
`deploy` uid, with gid 64323 for the password files and gid 64324 for `job-secrets/<app>/jobs-secret`; dirs 2750, files
0440). A snapshot of an app made before job secrets existed holds no `job-secrets/<app>/`: the command says so and
restores the password files alone; run `platform new-db` to create the job secret. The two trees are validated and
staged before either is moved; if a move still fails midway, `secrets/<app>/` may exist without `job-secrets/<app>/`:
move the placed `secrets/<app>/` aside and run the command again.

### Restore one app volume (stored files)

Every Docker volume an app declares in `app.yaml` (`app_<app>_<name>`, labelled `platform.app` / `platform.volume`) is in
every nightly snapshot, by its host mountpoint, together with a small manifest (`staging/volumes.tsv`). Volumes the app no
longer declares stay backed up until `rm-db`. `restore.sh volume` never writes into a live volume: it copies into a new,
empty scratch directory.

1. Stop the app, so nothing writes while you copy (`docker stop` the app's container, found with `docker ps`; a CI redeploy starts it again).
2. Restore into a scratch directory (it must exist, be empty, not a symlink and not inside a Docker volume directory):

   ```sh
   sudo mkdir /root/volrestore-<name>
   sudo /opt/platform/backup/restore.sh volume <app> <name> --into /root/volrestore-<name> [--snapshot <id>]
   ```

3. Inspect the files, then copy them into the live volume, keeping owners and modes (find its path with
   `docker volume inspect --format '{{.Mountpoint}}' app_<app>_<name>`):

   ```sh
   sudo cp -a /root/volrestore-<name>/. <mountpoint>/
   ```

   This merges: files absent from the snapshot are not deleted. If the volume itself is gone, create it first with
   `docker volume create --label platform.app=<app> --label platform.volume=<name> app_<app>_<name>` (or redeploy the
   app). The scratch directory needs free space equal to the volume.

4. Start the app (`docker start <app>`, or redeploy it), then delete the scratch directory.

Consistency caveat: the files are copied live while the app may be running, so a snapshot can hold a half-written file.
An app that needs a consistent snapshot of some data keeps that data in Postgres (backed up with a transactional dump),
not in a volume.

The runner Redis password (`/etc/platform/jobs-redis.password`, `root:64324 0640`) is in every nightly once the runner
is installed, and `restore.sh full` puts it back. It only works as a pair with `users.acl` (restored from the Redis
copy in the same snapshot): the ACL line carries the hash of that password, so restoring one without the other leaves
the runner failing `WRONGPASS`. Restore both from the same snapshot. The hub key files under `/var/lib/platform/notifs`
are intentionally NOT backed up (the notifs exchange re-delivers them): after a restore run `host-data install`,
let the exchange deliver the key, then run `host-jobs install`.

## 4. Rebuilt-host order (a whole new machine)

Order matters: the admin passwords must exist before the data stack starts, and the data stack before the restore.

Rollout order: `host-data install` must run before the first `host-backup install` that deploys the `backup.sh` that
backs up the job-secrets root (it creates that root; a nightly with the root missing fails the env phase). The same
holds on a rebuilt host: `install-data install` (step 4) creates the root `full` needs.

1. `install-deploy-user`
2. `install-backup restore-only` (needs only a valid `/etc/platform/backup.env`; installs restic and `restore.sh`, no
   timer, no unit, no data-stack requirement)
3. `restore.sh host-files` (on a host without the two admin password files; it writes each only when absent or
   byte-identical and refuses a differing file)
4. `install-data install`
5. `restore.sh full --confirm-destroy`
6. `install-backup install` (the normal full install, timer last)
7. `install-data verify` and the backup `verify`

`full` refuses unless the stack is fresh: the Postgres cluster must hold only `postgres` and templates, Redis must hold
no key and no ACL user besides `default`, `admin` and `health`, and the admin password files must already match the
snapshot. There is no override. It restores the secrets and job secrets (and the runner password file when the snapshot
holds one; a live copy that differs refuses), loads the Postgres globals, restores every database, re-applies
the `REVOKE CONNECT ... FROM PUBLIC` hardening on `postgres` and `template1`, loads Redis through a one-shot container
(the stack runs `appendonly yes`, which would ignore a bare RDB), recreates every backed-up app volume with its labels and
copies its files back with owners and modes kept (it refuses before changing anything when such a volume already exists;
a snapshot from before volume backups simply has none), and runs `install-data.sh verify` when that script is
present. No installer places `install-data.sh` on the host (it runs from the workstation), so on the Pi that step is
skipped and logged: run `make host-data HOST=<alias> ARGS="verify"` yourself as step 7.

### Moving to a new server

Use this to move to a bigger or different machine (or to rebuild after losing the old one). It extends the order
above; apps come back by redeploying them from CI, and their data comes back from the backup.

1. **Have the secrets ready from the password manager:** the restic password and the `backup.env` values (R2 access
   key id and secret, bucket endpoint). Nothing else is needed from the old host.
2. **Admin passwords:** these stay out of GitHub by decision. On a first install you create the Postgres and Redis admin
   password files by hand; on a move, `restore.sh host-files` (step 3 above) writes them back from the snapshot, and
   `full` refuses unless they match it. They are read only at first start and are already in every snapshot, so a
   separate copy in GitHub would help only if the backup were lost too.
3. **Prepare the host for CI.** Install Docker and curl, join the host to the tailnet with Tailscale SSH enabled, and tag
   it so the access policy lets `tag:ci` reach it as the `deploy` login only (the policy is edited by hand in the
   admin console). Then set `vars.PLATFORM_DEPLOY_HOST` (a variable of the GitHub environment `production`) to the new
   host's name, and `vars.PLATFORM_BUILD_ARCH` (a repository-level Actions variable) to its CPU architecture.
4. **Install the host pieces** in the order of section 4 above (deploy user with
   `make host-deploy-user HOST=<alias> ARGS="install --pubkey-file PATH"`, restore-only backup, `host-files`, data
   stack, `full` restore, normal backup install, verify). Then, before any redeploy:
   `make host-access-env HOST=<alias>` (writes `/etc/platform/access.env` from the `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD`
   variables of the GitHub environment `production`, so nothing is typed on the new host; without the file every deploy
   refuses to start),
   `make host-ingress HOST=<alias> ARGS="install"` (it creates the Docker network the deploy preflight needs) and
   `make host-jobs HOST=<alias> ARGS=install` (it creates the image registry root; without it every deploy exits 1
   naming `preflight`).
5. **Redeploy every app:** in GitHub, Actions, run the `app-deploy.yml` workflow on branch `main` with `apps: all`.
   Each app is tested, built and deployed on its own; one failing app does not stop the others. A blank host has no
   live tag, so no deploy is skipped as "going backwards".

What carries over and what does not:

- A same-architecture move needs no rebuild of the data. Logical dumps (the Postgres dump and the Redis RDB load)
  also restore across architectures, so a move from arm64 to amd64 or back is supported; only the images are rebuilt,
  for the architecture in `PLATFORM_BUILD_ARCH`.
- The deploy state (`/var/lib/platform/deploy`) and the local images are **not** in the backup. Rollback right after a
  move therefore exits 1 (`no previous deploy`) until a second deploy of that app has run on the new host.
- Redeploy-all pulls the images with the workflow's own short-lived token, so the packages stay private and the new
  host needs no standing registry credential.

### Retiring an app (removal)

Remove `apps/<name>/` by PR first, so nothing redeploys it, then run
`make host-app-rm HOST=<alias> ARGS="<app> --confirm <app> [--stop]"`. It deletes the app's containers, registry entry,
Redis keys and user, database and role, secrets, deploy state and local images (see
[`../data/README.md`](../data/README.md) "Removing an app"). The nightly snapshots keep the app's data until the restic
retention prunes them, so a removal made in error is recoverable with `restore.sh app`, `restore.sh secrets` and
`restore.sh volume` until then.

## 5. Wipe procedure (acceptance drill and any in-place recovery)

In this order:

1. **Fence the timer:** `sudo systemctl disable --now platform-backup.timer`. A nightly or `Persistent=` catch-up run
   after the wipe would otherwise write an empty newest snapshot that `latest` then restores, or a failed
   `last-run.tsv`.
2. **Record the snapshot id** to restore (from `restore.sh list` or the preceding `run-now`) and pass
   `--snapshot <id>` to `host-files` and `full`; `full` prints the snapshot it chose.
3. Compose down with `-v`, remove the disposable apps' secret and job-secrets dirs, **remove the two admin password files**,
   **and remove every app volume** (`docker volume ls --filter label=platform.app`, then `docker volume rm` each), so
   the drill exercises the rebuilt-host order above. `full` refuses while a volume it would recreate still exists.
4. Follow section 4 from step 3 on. The final `install-backup install` re-enables the timer; `verify` FAILs if it was
   left off.
5. Expect a `Persistent=` catch-up run when the timer is re-enabled after a missed 03:35 (the installer never invokes
   the service itself, but systemd may fire it on enable). It takes the shared lock and its snapshot is post-wipe. Wait
   for `systemctl is-active platform-backup.service` to clear before the final `run-now` and `verify`, and never restore
   from that snapshot.

## 6. Troubleshooting

- `restore: missing directory ...`: run `install-backup restore-only`; the restore never creates the state dirs.
- Exit 2 means a refusal or bad input and nothing was changed; exit 1 names the step that failed.
- A one-shot Redis loader left running after a failed run (`platform-data-redis-restore-loader`, named after the
  Redis container): `docker rm -f` it before retrying. The real Redis is left stopped after a failed load: check the
  log (`/var/log/platform-backup/<date>.log`), fix the cause, then wipe the stack again (section 5, step 3) and re-run
  from section 4 step 4: `full` refuses a stack that already holds data, which a half-finished restore does.
- `restore: step 'redis-stop-check' failed`: compose stop selected no running Redis container (check the compose
  file `name:` and `PLATFORM_BACKUP_REDIS_CONTAINER`). Nothing was changed.
- `restore: step 'app-pg-restore' failed` (single-app restore): the new database `<db>_restore` was already created and is
  now half-restored. Drop it before retrying (`sudo docker exec -i platform-data-postgres psql -U postgres -c 'DROP
  DATABASE "<db>_restore"'`), because `app` refuses an `--into` name that already exists.
- `full` validates the whole snapshot (globals, dump names, Redis files, every app secrets and job-secrets directory, the Redis image and
  `/data` mount) before it changes anything, so a refusal (exit 2) at that point needs no wipe: fix the cause (for
  example pick a complete `--snapshot`) and re-run.
- `full` refusing with a volume that "already exists", or failing at `volume-create` / `volume-copy` (after the databases
  and Redis were loaded): remove the named app volume(s) (`docker volume rm`), then re-run `full` after wiping the data
  layer as above; or leave the loaded data alone and restore the files of the missing volume with `restore.sh volume`
  (create it first: `docker volume create --label platform.app=<app> --label platform.volume=<name> app_<app>_<name>`).
- `--keep` leaves the restore directory (`/var/lib/platform/backup/restore/<stamp>`, root only; it holds restored dumps
  and secrets) in place for inspection; delete it when done.
