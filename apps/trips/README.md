# trips

Plan trips together on one shared timeline. Built from the `go-react` template (Go server with chi, pgx + sqlc and
goose, embedding a Vite + React page); template details are in
[`../../templates/go-react/README.md`](../../templates/go-react/README.md).

## Notifications

The app sets `notifs: true` in `app.yaml`, so notifications go out through 4irl-notifs (phone, Discord or webhook). After
the first deploy, run the manual `notifs-exchange` workflow for this app to fetch its key; until then the host refuses
the app's notifs key. See "Notifications" in [`../README.md`](../README.md) for the one-time operator steps. The setup
and destination routes (`/api/notify/*`) are unchanged from the template.

## Member search

`GET /api/members?q=<prefix>` suggests people who have signed in to this app, by the first letters of their email. It is
unchanged from the template (2-character minimum, 8-row cap, 60 requests per rolling minute per viewer, the typed text
is never logged).

## Development

Run tests with `make test-app APP=trips`; regenerate sqlc with `make app-sqlc APP=trips` after changing
`sql/queries.sql` or the migrations. Every migration must stay compatible with the previous app version.
