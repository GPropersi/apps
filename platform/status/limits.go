package main

import "time"

// Every threshold of the status page and the alerter lives here; docs must quote the same numbers (test_limits_docs.sh
// checks AppNearCapPct, PgBouncerApps and PgBouncerConnPct against the READMEs), so change a value here and in the docs together.
const (
	// SnapshotStale: a host.tsv older than this makes every section Stale and alerts "collector stale".
	SnapshotStale = 90 * time.Second
	// MemAlertPct: host memory used above this percent (strictly) for MemAlertSamples samples alerts.
	MemAlertPct = 80
	// MemClearPct: an alerted memory state clears only below this percent (hysteresis, no flapping at 78%).
	MemClearPct = 75
	// MemAlertSamples: consecutive collector samples above MemAlertPct needed to alert (60 s at 30 s per sample).
	MemAlertSamples = 2
	// AppNearCapPct: an app at or above this percent of its memory cap is flagged near-cap (page only, never alerts).
	AppNearCapPct = 90
	// BackupStale: no backup ok within this long since last_ok_end (or first_seen before any ok) alerts.
	BackupStale = 26 * time.Hour
	// RunnerStale: the jobs runner is stale when its runner.tsv heartbeat is older than this (strictly).
	RunnerStale = 60 * time.Second
	// UnknownSamples: consecutive samples of a "-" source before "<source> unknown" alerts.
	UnknownSamples = 2
	// DownSamples: consecutive samples of a down app, Postgres, Redis or platform-status before it alerts.
	DownSamples = 2
	// HealthzSamples: consecutive failed alerter ticks of the page /healthz probe before it alerts.
	HealthzSamples = 2
	// AlerterTick: the alerter loop period.
	AlerterTick = 30 * time.Second
	// HealthzProbeTimeout: the alerter's probe of the page /healthz.
	HealthzProbeTimeout = 3 * time.Second
	// HealthcheckPageTimeout: `status healthcheck page` gives the page's own /healthz this long.
	HealthcheckPageTimeout = 2 * time.Second
	// AlerterHeartbeatStale: `status healthcheck alerter` fails when the alerts.tsv heartbeat is this old or older (passes only strictly under it).
	AlerterHeartbeatStale = 90 * time.Second
	// FlushTimeout: on shutdown the alerter delivers queued alerts for at most this long.
	FlushTimeout = 8 * time.Second
	// PgBouncerApps: the PgBouncer notice shows at this many registered apps.
	PgBouncerApps = 15
	// PgBouncerConnPct: the PgBouncer notice shows when pg_conns reaches this percent of pg_max_conns.
	PgBouncerConnPct = 70
	// RunsPerApp: how many recent job runs the page shows per app.
	RunsPerApp = 20
	// RunErrorChars: job-run error text is cut to this many characters (it is app-controlled).
	RunErrorChars = 200
)
