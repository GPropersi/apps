package main

import (
	"errors"
	"fmt"
	"io/fs"
	"sort"
	"time"
)

func (m *Model) buildServices(src Sources) {
	if e := srcErr("services.tsv", src.Services); e != "" {
		m.ServicesErr = e
		return
	}
	rows, err := ParseServices(src.Services.Data)
	if err != nil {
		m.ServicesErr = err.Error()
		return
	}
	m.Services = rows
	// The one docker-unknown predicate: both docker-derived rows exist and read "-". App rows are never consulted.
	st, stOK := m.service(SvcStatus)
	al, alOK := m.service(SvcAlerter)
	m.DockerUnknown = stOK && alOK && st.State == SvcUnknown && al.State == SvcUnknown
}

// service returns the named services.tsv row.
func (m *Model) service(name string) (ServiceRow, bool) {
	for _, r := range m.Services {
		if r.Name == name {
			return r, true
		}
	}
	return ServiceRow{}, false
}

// buildRuns parses every runs file; one bad file marks the whole history as an error (RunsErr) and no app shows runs.
func (m *Model) buildRuns(src Sources) map[string][]Run {
	byApp := map[string][]Run{}
	for i, s := range src.Runs {
		if e := srcErr(fmt.Sprintf("runs file %d", i+1), s); e != "" {
			m.RunsErr = e
			return nil
		}
		runs, err := ParseRuns(s.Data)
		if err != nil {
			m.RunsErr = err.Error()
			return nil
		}
		for _, r := range runs {
			r.Error = cutRunes(r.Error, RunErrorChars)
			byApp[r.App] = append(byApp[r.App], r)
		}
	}
	for app, runs := range byApp {
		sort.SliceStable(runs, func(i, j int) bool {
			if !runs[i].EndedAt.Equal(runs[j].EndedAt) {
				return runs[i].EndedAt.After(runs[j].EndedAt)
			}
			return runs[i].RunID > runs[j].RunID
		})
		if len(runs) > RunsPerApp {
			runs = runs[:RunsPerApp]
		}
		byApp[app] = runs
	}
	return byApp
}

func cutRunes(s string, n int) string {
	r := []rune(s)
	if len(r) <= n {
		return s
	}
	return string(r[:n])
}

func (m *Model) buildApps(src Sources) {
	runs := m.buildRuns(src)
	m.Apps.AsOf = m.CollectedAt
	if e := srcErr("apps.tsv", src.Apps); e != "" {
		m.Apps.Err = e
		return
	}
	rows, err := ParseApps(src.Apps.Data)
	if err != nil {
		m.Apps.Err = err.Error()
		return
	}
	// List-source rule: the list is trusted only when host.tsv app_count is numeric and equals the line count.
	switch {
	case !m.HostOK:
		m.Apps.Err = "apps list cannot be verified: " + m.StaleReason
		return
	case !m.Host.AppCount.OK:
		m.Apps.Err = "apps list source error: the collector could not read the registry (app_count is -)"
		return
	case m.Host.AppCount.Val != int64(len(rows)):
		m.Apps.Err = fmt.Sprintf("apps list source error: app_count %d but %d lines", m.Host.AppCount.Val, len(rows))
		return
	}
	m.AppsListOK = true
	views := make([]AppView, 0, len(rows))
	for _, r := range rows {
		h := RowHealth(r)
		v := AppView{
			Name: r.App, Health: h, State: r.State, DockerHealth: r.DockerHealth, Probe: r.Probe,
			NoHealthCheck: r.Probe == "na", Tag: r.Tag, DeployedAt: r.DeployedAt, MemCurrent: r.MemCurrent,
			MemCap: r.MemCap, Hostname: r.Hostname, DisplayName: r.DisplayName, NotifsAppID: r.NotifsAppID,
			Runs: runs[r.App],
		}
		if r.MemCurrent.OK && r.MemCap.OK && r.MemCap.Val > 0 && r.MemCurrent.Val*100 >= r.MemCap.Val*AppNearCapPct {
			v.NearCap = true
		}
		if m.Stale {
			// Stale carries the row's last-known health, derived from the stale snapshot itself (rule 1 skipped),
			// so a page restart changes nothing.
			v.Health = Stale
			v.LastSeen = fmt.Sprintf("last seen %s at %s", h, m.CollectedAt.Format("15:04"))
		}
		views = append(views, v)
	}
	sort.SliceStable(views, func(i, j int) bool {
		if ri, rj := problemRank(views[i].Health), problemRank(views[j].Health); ri != rj {
			return ri < rj
		}
		return views[i].Name < views[j].Name
	})
	m.Apps.Val = views
}

func (m *Model) buildMemory() {
	m.Memory.AsOf = m.CollectedAt
	if !m.HostOK {
		m.Memory.Err = "memory unavailable: " + m.StaleReason
		return
	}
	pct, ok := m.Host.MemUsedPct()
	if !ok {
		m.Memory.Err = "memory unavailable: host.tsv has no usable memory values"
		return
	}
	// Thresholds compare in integers so exactly 80% never flips on float rounding; UsedPct is for display.
	m.Memory.Val = MemoryView{TotalKB: m.Host.MemTotalKB.Val, AvailKB: m.Host.MemAvailKB.Val, UsedPct: pct, High: m.memAbove(MemAlertPct)}
}

func (m *Model) buildBackup(src Sources) {
	if e := srcErr("last-run.tsv", src.LastRun); e != "" {
		// A file that does not exist yet means no backup has ever run: the page shows it as neutral ("never happened"),
		// while the error fields stay set so the alert rules read it exactly as before.
		m.BackupNever = errors.Is(src.LastRun.Err, fs.ErrNotExist)
		m.LastRunErr = e
		m.Backup.Err = e
		return
	}
	l, err := ParseLastRun(src.LastRun.Data)
	if err != nil {
		m.LastRunErr = err.Error()
		m.Backup.Err = err.Error()
		return
	}
	m.LastRun = l
	age := m.Now.Sub(l.End)
	h := Healthy
	if l.Result != "ok" || age > BackupStale {
		h = Down
	}
	m.Backup.Val = BackupView{Last: l, Age: age, Health: h}
	m.Backup.AsOf = l.End
}

func (m *Model) buildJobs(src Sources) {
	m.Jobs.AsOf = src.Jobs.ModTime
	if e := srcErr("jobs.tsv", src.Jobs); e != "" {
		m.JobsNever = errors.Is(src.Jobs.Err, fs.ErrNotExist) // no jobs file yet: neutral on the page
		m.Jobs.Err = e
		return
	}
	rows, err := ParseJobs(src.Jobs.Data)
	if err != nil {
		m.Jobs.Err = err.Error()
		return
	}
	m.Jobs.Val = JobsView{Jobs: rows}
}

func (m *Model) buildRunner(src Sources) {
	if e := srcErr("runner.tsv", src.Runner); e != "" {
		m.RunnerErr = e
		return
	}
	r, err := ParseRunner(src.Runner.Data)
	if err != nil {
		m.RunnerErr = err.Error()
		return
	}
	m.Runner = r
}

// runnerStaleAt reports whether the runner heartbeat is over RunnerStale old at now; an unreadable runner.tsv counts
// as stale (nothing proves the runner is alive).
func (m *Model) runnerStaleAt(now time.Time) bool {
	d := now.Sub(m.Runner.HeartbeatAt)
	return m.RunnerErr != "" || d > RunnerStale || d < -RunnerStale // a far-future heartbeat is not alive either
}

// memAbove reports used memory strictly above pct percent of the total, in integers; false when memory is unreadable.
func (m *Model) memAbove(pct int64) bool {
	if _, ok := m.Host.MemUsedPct(); !ok {
		return false
	}
	return (m.Host.MemTotalKB.Val-m.Host.MemAvailKB.Val)*100 > m.Host.MemTotalKB.Val*pct
}

// memBelow reports used memory strictly below pct percent of the total, in integers.
func (m *Model) memBelow(pct int64) bool {
	if _, ok := m.Host.MemUsedPct(); !ok {
		return false
	}
	return (m.Host.MemTotalKB.Val-m.Host.MemAvailKB.Val)*100 < m.Host.MemTotalKB.Val*pct
}

func (m *Model) buildPlatform() {
	m.Platform.AsOf = m.CollectedAt
	var rows []PlatformRow
	svcRow := func(label, name string) PlatformRow {
		if m.ServicesErr != "" {
			return PlatformRow{Name: label, Health: Unknown, Detail: m.ServicesErr}
		}
		r, ok := m.service(name)
		if !ok {
			return PlatformRow{Name: label, Health: Unknown, Detail: "no row in services.tsv"}
		}
		h := Unknown
		switch r.State {
		case SvcUp:
			h = Healthy
		case SvcDown:
			h = Down
		}
		if m.Stale {
			h = Stale
		}
		return PlatformRow{Name: label, Health: h, Detail: r.Detail}
	}
	rows = append(rows, svcRow("Postgres", SvcPostgres), svcRow("Redis", SvcRedis))

	runner := PlatformRow{Name: "Jobs runner", Health: Healthy, Detail: "heartbeat " + m.Runner.HeartbeatAt.Format("15:04:05")}
	if m.RunnerErr != "" {
		runner = PlatformRow{Name: "Jobs runner", Health: Unknown, Detail: m.RunnerErr}
	} else if m.runnerStaleAt(m.Now) {
		runner = PlatformRow{Name: "Jobs runner", Health: Down, Detail: fmt.Sprintf("heartbeat %ds old", int(m.Now.Sub(m.Runner.HeartbeatAt).Seconds()))}
	}
	rows = append(rows, runner, svcRow("Status page", SvcStatus), svcRow("Alerter", SvcAlerter))

	collector := PlatformRow{Name: "Collector", Health: Healthy, Detail: "snapshot " + m.CollectedAt.Format("15:04:05")}
	if m.Stale {
		collector = PlatformRow{Name: "Collector", Health: Stale, Detail: m.StaleReason}
	}
	rows = append(rows, collector)
	m.Platform.Val = rows
}

func (m *Model) buildPgBouncer() {
	apps, appsOK := int64(0), false
	switch {
	case m.HostOK && m.Host.AppCount.OK:
		apps, appsOK = m.Host.AppCount.Val, true
	case m.AppsListOK:
		apps, appsOK = int64(len(m.Apps.Val)), true
	}
	if appsOK && apps >= PgBouncerApps {
		m.PgBouncer = PgBouncer{Show: true, Reason: fmt.Sprintf("%d registered apps (notice at %d)", apps, PgBouncerApps)}
		return
	}
	if m.HostOK && m.Host.PgConns.OK && m.Host.PgMaxConns.OK && m.Host.PgMaxConns.Val > 0 &&
		m.Host.PgConns.Val*100 >= m.Host.PgMaxConns.Val*PgBouncerConnPct {
		m.PgBouncer = PgBouncer{Show: true, Reason: fmt.Sprintf("Postgres connections %d of %d (notice at %d%%)", m.Host.PgConns.Val, m.Host.PgMaxConns.Val, PgBouncerConnPct)}
	}
}
