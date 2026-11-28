# birthdays

A family birthday list with reminders: each person keeps their own birthdays, can share them with other family
members, track gift ideas, and choose how many days ahead to be reminded. Built from the `go-react` template (Go server
with chi, pgx + sqlc and goose, embedding a Vite + React page); template details are in
[`../../templates/go-react/README.md`](../../templates/go-react/README.md).

## Notifications

The app sets `notifs: true` in `app.yaml`, so reminders go out through 4irl-notifs (phone, Discord or webhook). After
the first deploy, run the manual `notifs-exchange` workflow for this app to fetch its key; until then the host refuses
the app's notifs key and reminders are not sent. See "Notifications" in [`../README.md`](../README.md) for the one-time
operator steps and how the exchange works.

### Setup-page return link

The phone setup link carries an optional `return=` param so the setup page can link back to Birthdays. It resolves, in
order, to `NOTIFS_RETURN_URL` if set, else `https://<APP_HOSTNAME>.<PLATFORM_DOMAIN>/` when both are set, else it is
omitted. A value that is not a well-formed `https` URL (no userinfo, no port, at most 400 characters) is also omitted,
and startup logs `return_url` and `return_url_reason` (empty when the URL was accepted).

## Jobs

Jobs follow [`platform/jobs/CONTRACT.md`](../../platform/jobs/CONTRACT.md).

- `reminder-scan` runs daily at 07:00 in the schedule zone (with catch-up) and enqueues one `send-reminder` per
  reminder that is due today; duplicates are ignored.
- `send-reminder` sends one reminder through 4irl-notifs and records the outcome (`sent`, `skipped` or `failed`). It
  re-checks access and the birthday date first, so a stale reminder is skipped, not sent.

## Share suggestions

`GET /api/members?q=<prefix>&birthday=<id>` suggests people who have signed in to this app (anyone with a `users` row),
by the first letters of their email, for the owner composing a share. Typing a full email still shares with someone who
has not signed in; suggestions are only an aid.

- Answer: `200 {"members": [...]}` (never `null`), at most 8 emails in byte order (`ORDER BY email COLLATE "C"`). The
  viewer and everyone already shared on that birthday are left out. A `q` that is shorter than 2 or longer than 64
  characters, or holds a character outside printable ASCII, gives `200 {"members": []}` without a query.
- Order of checks: auth, then ownership (`404 not_found` for a missing, non-numeric or invisible `birthday`; `403
  not_owner` for a recipient), then the limiter, then `q`. Ownership failures do their cheap lookup without consuming
  budget.
- Limit: 60 requests per rolling 60 s per viewer email; over it gives `429 rate_limited` with a `Retry-After` header
  (whole seconds, minimum 1). Every call that passes authorisation consumes budget, valid `q` or not.
- Matching is a range query (`~>=~` / `~<~` with bound parameters), so `%`, `_` and `\` are ordinary characters.
  Migration `00003_users_email_prefix_idx.sql` adds the `text_pattern_ops` index that serves it; it is additive and safe
  for the previous app version.
- Privacy: a suggestion reveals that an email has signed in to this app. Mitigations: authenticated only, owner-only,
  2-character minimum, 8-row cap, per-viewer rate limit, and the term is never logged.

## Shared platform package

`internal/platform/` is the shared helper package; never edit it inside this app. It is a copy of the template's, and
a lint compares the two, so change the template and copy it over.

## Development

Run tests with `make test-app APP=birthdays`; regenerate sqlc with `make app-sqlc APP=birthdays` after changing
`sql/queries.sql` or the migrations. Every migration must stay compatible with the previous app version, because a
rollback never reverts the schema.
