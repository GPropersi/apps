package main

import (
	"fmt"
	"strings"
	"time"
)

// The page view: the Model turned into display strings, shared by the server-rendered HTML and the /api/status JSON
// (one view model, so the script patches exactly what the server rendered).
//
// Rich text: any string field may carry time tokens, `[[time:<UTC ISO 8601>|<fmt>]]` with fmt hm, hms or dt. The
// template and status.js both turn a token into a <time datetime=UTC> element; status.js converts it to the viewer's
// zone with an explicit zone label, the server fallback is the UTC text with a "UTC" label. Everything else in a
// string is plain text (escaped by html/template, set with textContent by the script), so app-controlled text never
// becomes markup.

// Pill is a state marker: its text and icon carry the state, never colour alone.
type Pill struct {
	Class string `json:"class"` // healthy|degraded|down|unknown|stale
	Icon  string `json:"icon"`
	Text  string `json:"text"`
}

func pillFor(h Health, text string) Pill {
	switch h {
	case Healthy:
		return Pill{"healthy", "●", text}
	case Degraded:
		return Pill{"degraded", "▲", text}
	case Down:
		return Pill{"down", "✖", text}
	case Stale:
		return Pill{"stale", "◷", text}
	}
	return Pill{"unknown", "?", text}
}

// ErrView is a section whose source could not be read; only that section shows it.
type ErrView struct {
	Title  string `json:"title"`
	Detail string `json:"detail"`
}

// Banner is the summary headline. Its JSON form is the "server-supplied banner string" status.js compares.
type Banner struct {
	Class    string `json:"class"` // ok|warn
	Headline string `json:"headline"`
	Detail   string `json:"detail"`
}

// RunItem is one job run in an app's history.
type RunItem struct {
	Started string `json:"started"`
	Job     string `json:"job"`
	Result  string `json:"result"`
	Took    string `json:"took"`
}

// AppItem is one app row.
type AppItem struct {
	Key       string    `json:"key"`
	Name      string    `json:"name"`
	Href      string    `json:"href"` // only for Healthy and Degraded rows
	Pill      Pill      `json:"pill"`
	IDs       string    `json:"ids"`
	LastSeen  string    `json:"last_seen"`
	Info      string    `json:"info"`
	HasMeter  bool      `json:"has_meter"`
	MemPct    int       `json:"mem_pct"`
	MemLabel  string    `json:"mem_label"`
	Notes     []string  `json:"notes"`
	RunsLabel string    `json:"runs_label"`
	RunsErr   string    `json:"runs_err"`
	Runs      []RunItem `json:"runs"`
}

// AppsSection is the Apps card.
type AppsSection struct {
	Err   *ErrView  `json:"err"`
	Empty bool      `json:"empty"` // a parsed app_count of 0 with zero lines, never a source error
	AsOf  string    `json:"as_of"`
	Items []AppItem `json:"items"`
}

// PlatformItem is one platform row.
type PlatformItem struct {
	Name   string `json:"name"`
	Pill   Pill   `json:"pill"`
	Detail string `json:"detail"`
}

// PlatformSection is the Platform card.
type PlatformSection struct {
	AsOf  string         `json:"as_of"`
	Items []PlatformItem `json:"items"`
}

// MemorySection is the Memory card (host memory, Postgres connections and the PgBouncer notice).
type MemorySection struct {
	Err       *ErrView `json:"err"`
	AsOf      string   `json:"as_of"`
	Unknown   string   `json:"unknown"` // set while the snapshot is stale: memory is not shown as a value
	HasMeter  bool     `json:"has_meter"`
	MemPct    int      `json:"mem_pct"`
	Pill      *Pill    `json:"pill"`
	Text      string   `json:"text"`
	Conns     string   `json:"conns"`
	PgBouncer string   `json:"pgbouncer"`
}

// BackupSection is the Last backup card. Neutral is the "never happened" text (not an error).
type BackupSection struct {
	Err     *ErrView `json:"err"`
	AsOf    string   `json:"as_of"`
	Neutral string   `json:"neutral"`
	Pill    *Pill    `json:"pill"`
	Text    string   `json:"text"`
}

// JobsSection is the Jobs card.
type JobsSection struct {
	Err     *ErrView `json:"err"`
	AsOf    string   `json:"as_of"`
	Neutral string   `json:"neutral"`
	Text    string   `json:"text"`
}

// PageView is the whole page, and the /api/status body.
type PageView struct {
	CollectedAt string          `json:"collected_at"` // empty when host.tsv is unreadable
	GeneratedAt string          `json:"generated_at"`
	Stale       bool            `json:"stale"`
	Banner      Banner          `json:"banner"`
	Apps        AppsSection     `json:"apps"`
	Platform    PlatformSection `json:"platform"`
	Memory      MemorySection   `json:"memory"`
	Backup      BackupSection   `json:"backup"`
	Jobs        JobsSection     `json:"jobs"`
}

// Time token formats.
const (
	fmtHM  = "hm"
	fmtHMS = "hms"
	fmtDT  = "dt"
)

func isoTime(t time.Time) string {
	if t.IsZero() {
		return ""
	}
	return t.UTC().Format("2006-01-02T15:04:05Z")
}

// timeTok is a time token; a zero time reads "an unknown time".
func timeTok(t time.Time, format string) string {
	if t.IsZero() {
		return "an unknown time"
	}
	return "[[time:" + isoTime(t) + "|" + format + "]]"
}

// cleanText keeps a token opener out of file-derived text, so no input can forge a time element.
func cleanText(s string) string {
	// Loop: a single pass leaves "[[" behind for "[[[" and so could still forge a token.
	for strings.Contains(s, "[[") {
		s = strings.ReplaceAll(s, "[[", "[ [")
	}
	return s
}

func plural(n int, one, many string) string {
	if n == 1 {
		return fmt.Sprintf("1 %s", one)
	}
	return fmt.Sprintf("%d %s", n, many)
}

// ageText is a coarse age for a Stale pill: "45 s", "9 min", "3 h".
func ageText(d time.Duration) string {
	switch {
	case d < 0:
		return "0 s"
	case d < 100*time.Second:
		return fmt.Sprintf("%d s", int(d.Seconds()))
	case d < 100*time.Minute:
		return fmt.Sprintf("%d min", int(d.Minutes()))
	}
	return fmt.Sprintf("%d h", int(d.Hours()))
}

func gib(kb int64) string { return fmt.Sprintf("%.1f GiB", float64(kb)/(1024*1024)) }

// displayMemPct rounds the used percent for display, but never shows MemAlertPct or less while the High pill is up
// (80.3% would round to 80 beside an "above 80%" alert).
func displayMemPct(mv MemoryView) int {
	pct := int(mv.UsedPct + 0.5)
	if mv.High && pct <= MemAlertPct {
		pct = MemAlertPct + 1
	}
	return pct
}

func errView(title, detail string) *ErrView {
	return &ErrView{Title: title, Detail: cleanText(sanitizeText(detail, 160))}
}

// BuildView turns a model into the page view. domain is the platform domain for app links ("" means no links).
func BuildView(m Model, domain string) PageView {
	v := PageView{CollectedAt: isoTime(m.CollectedAt), GeneratedAt: isoTime(m.Now), Stale: m.Stale}
	staleAge := ageText(m.Now.Sub(m.CollectedAt))
	stalePill := func() Pill {
		if m.CollectedAt.IsZero() {
			return pillFor(Stale, "Stale")
		}
		return pillFor(Stale, "Stale · "+staleAge)
	}

	// Apps. A Stale pill belongs only to snapshot-fed data; the backup and jobs cards below read their own files and
	// never get one, even while the snapshot is stale.
	v.Apps.AsOf = isoTime(m.Apps.AsOf)
	if m.Apps.Err != "" {
		v.Apps.Err = errView("Couldn't read the apps list.", m.Apps.Err)
	} else {
		v.Apps.Empty = m.AppsListOK && len(m.Apps.Val) == 0
		for _, a := range m.Apps.Val {
			v.Apps.Items = append(v.Apps.Items, appItem(m, a, domain, stalePill))
		}
	}

	// Platform rows.
	v.Platform.AsOf = isoTime(m.Platform.AsOf)
	for _, r := range m.Platform.Val {
		it := PlatformItem{Name: r.Name, Detail: cleanText(sanitizeText(r.Detail, 160))}
		switch r.Health {
		case Healthy:
			it.Pill = pillFor(Healthy, "Up")
		case Down:
			it.Pill = pillFor(Down, "Down")
		case Stale:
			it.Pill = stalePill()
			it.Detail = ""
			if r.Name == "Collector" {
				it.Detail = "Last ran " + timeTok(m.CollectedAt, fmtHMS) + "."
			}
		default:
			it.Pill = pillFor(Unknown, "Unknown")
		}
		v.Platform.Items = append(v.Platform.Items, it)
	}

	buildMemorySection(&v, m)
	buildBackupSection(&v, m)
	buildJobsSection(&v, m)
	v.Banner = buildBanner(m)
	return v
}

func appItem(m Model, a AppView, domain string, stalePill func() Pill) AppItem {
	it := AppItem{Key: a.Name, Name: a.Name, Notes: []string{}}
	if a.Health == Stale {
		it.Pill = stalePill()
		// "last seen <state> at HH:MM": the model computed the state, the time is shown in the viewer's zone.
		if rest, ok := strings.CutPrefix(a.LastSeen, "last seen "); ok {
			if state, _, found := strings.Cut(rest, " at "); found {
				it.LastSeen = "last seen " + cleanText(state) + " at " + timeTok(m.CollectedAt, fmtHM)
			}
		}
	} else {
		it.Pill = pillFor(a.Health, string(a.Health))
	}
	if (a.Health == Healthy || a.Health == Degraded) && domain != "" && appNameRE.MatchString(a.Hostname) {
		it.Href = "https://" + a.Hostname + "." + domain
	}
	var ids []string
	if a.DisplayName != "" && a.DisplayName != "-" {
		ids = append(ids, cleanText(sanitizeText(a.DisplayName, 80)))
	}
	if a.NotifsAppID != "" && a.NotifsAppID != "-" {
		ids = append(ids, "(app_id "+cleanText(sanitizeText(a.NotifsAppID, 80))+")")
	}
	it.IDs = strings.Join(ids, " ")

	info := "Deployed time unknown"
	if t, err := parseTime(a.DeployedAt, true); err == nil && !t.IsZero() {
		info = "Deployed " + timeTok(t, fmtDT)
	}
	if a.Tag != "" && a.Tag != "-" {
		info += " · " + cleanText(sanitizeText(a.Tag, 64))
	}
	it.Info = info

	it.MemLabel = "Memory unknown"
	if !m.Stale && a.MemCurrent.OK && a.MemCap.OK && a.MemCap.Val > 0 {
		pct := a.MemCurrent.Val * 100 / a.MemCap.Val
		it.HasMeter = true
		it.MemPct = int(min(pct, 100))
		it.MemLabel = fmt.Sprintf("%d%% of memory cap", pct)
	}

	if a.Health != Stale {
		switch {
		case a.State == "absent":
			it.Notes = append(it.Notes, "No container exists for this app.")
		case (a.Health == Down || a.Health == Unknown) && a.State != "":
			it.Notes = append(it.Notes, "Docker state: "+cleanText(sanitizeText(a.State, 32))+".")
		}
		if a.NoHealthCheck {
			it.Notes = append(it.Notes, "No health check: the app only has to stay running.")
		}
		if a.NearCap {
			it.Notes = append(it.Notes, "Near its memory cap. Consider raising memory_cap.")
		}
	}

	it.RunsLabel = fmt.Sprintf("Recent runs (%d)", len(a.Runs))
	if m.RunsErr != "" {
		it.RunsErr = "Run history could not be read."
	}
	for _, r := range a.Runs {
		res := cleanText(sanitizeText(r.Result, 40))
		if r.Error != "" { // already cut to RunErrorChars by the model; escaped at render time
			res += ": " + cleanText(sanitizeText(r.Error, RunErrorChars))
		}
		took := "-"
		if r.DurationMS.OK {
			took = fmt.Sprintf("%.1f s", float64(r.DurationMS.Val)/1000)
		}
		it.Runs = append(it.Runs, RunItem{Started: timeTok(r.StartedAt, fmtDT), Job: cleanText(sanitizeText(r.Job, 64)), Result: res, Took: took})
	}
	return it
}

func buildMemorySection(v *PageView, m Model) {
	s := &v.Memory
	s.AsOf = isoTime(m.Memory.AsOf)
	switch {
	case m.Memory.Err != "" && m.HostOK:
		s.Err = errView("Couldn't read host memory.", m.Memory.Err)
		return
	case m.Stale:
		s.Unknown = "Unknown. Memory was last read " + timeTok(m.CollectedAt, fmtHMS) + "."
		if m.CollectedAt.IsZero() {
			s.Unknown = "Unknown. Memory has never been read."
		}
		return
	}
	mv := m.Memory.Val
	s.HasMeter = true
	s.MemPct = displayMemPct(mv)
	s.Text = fmt.Sprintf("%s used of %s (%d%%). %s available. Alerts above %d%%; clears below %d%%.",
		gib(mv.TotalKB-mv.AvailKB), gib(mv.TotalKB), s.MemPct, gib(mv.AvailKB), MemAlertPct, MemClearPct)
	if mv.High {
		p := pillFor(Degraded, "High")
		s.Pill = &p
	}
	if m.Host.PgConns.OK && m.Host.PgMaxConns.OK {
		s.Conns = fmt.Sprintf("Postgres connections: %d of %d.", m.Host.PgConns.Val, m.Host.PgMaxConns.Val)
	} else {
		s.Conns = "Postgres connections: unknown."
	}
	if m.PgBouncer.Show {
		s.PgBouncer = "PgBouncer: consider adding it now. " + cleanText(m.PgBouncer.Reason) + "."
	} else {
		s.PgBouncer = fmt.Sprintf("PgBouncer: not needed yet (trigger at %d apps or %d%% of connections).", PgBouncerApps, PgBouncerConnPct)
	}
}

func buildBackupSection(v *PageView, m Model) {
	s := &v.Backup
	switch {
	case m.BackupNever:
		s.Neutral = "No backup has run yet."
		return
	case m.Backup.Err != "":
		s.Err = errView("Couldn't read the backup status.", m.Backup.Err)
		return
	}
	b := m.Backup.Val
	s.AsOf = isoTime(m.Backup.AsOf)
	took := b.Last.End.Sub(b.Last.Start)
	switch {
	case b.Last.Result != "ok":
		p := pillFor(Down, "Failed")
		s.Pill = &p
		s.Text = timeTok(b.Last.End, fmtDT) + "."
		if ph := cleanText(sanitizeText(b.Last.FailedPhase, 40)); ph != "" && ph != "-" {
			s.Text += " Failed phase: " + ph + "."
		}
	case b.Health == Down:
		p := pillFor(Down, "Overdue")
		s.Pill = &p
		s.Text = fmt.Sprintf("No successful backup in over %d hours. Last one finished %s.", int(BackupStale.Hours()), timeTok(b.Last.End, fmtDT))
	default:
		p := pillFor(Healthy, "OK")
		s.Pill = &p
		s.Text = "Finished " + timeTok(b.Last.End, fmtDT)
		if took > 0 {
			s.Text += ", " + ageText(took)
		}
		s.Text += "."
	}
}

// failingResult reports a jobs.tsv last_result that means the last run did not succeed.
func failingResult(r string) bool {
	switch r {
	case "failed", "timeout", "dead_lettered", "interrupted", "refused_config":
		return true
	}
	return false
}

func buildJobsSection(v *PageView, m Model) {
	s := &v.Jobs
	switch {
	case m.JobsNever:
		s.Neutral = "No job runs recorded."
		return
	case m.Jobs.Err != "":
		s.Err = errView("Couldn't read job history.", m.Jobs.Err)
		return
	}
	s.AsOf = isoTime(m.Jobs.AsOf)
	hb := "Runner heartbeat unreadable."
	if m.RunnerErr == "" {
		hb = "Runner heartbeat " + ageText(m.Now.Sub(m.Runner.HeartbeatAt)) + " ago."
	}
	failing := 0
	for _, j := range m.Jobs.Val.Jobs {
		if failingResult(j.LastResult) {
			failing++
		}
	}
	jobs := plural(len(m.Jobs.Val.Jobs), "job", "jobs") + " scheduled"
	if failing == 0 {
		s.Text = hb + " " + jobs + "; none failing."
	} else {
		s.Text = hb + " " + jobs + "; " + fmt.Sprintf("%d failing.", failing)
	}
}

// bannerItem is one non-healthy item; class orders them worst first (1 Down, 2 Unknown or source error, 3 Stale,
// 4 High or Degraded), and the slice is appended in the fixed sub-order apps, platform, backup, memory.
type bannerItem struct {
	class  int
	source bool // a section source error
	text   string
}

func buildBanner(m Model) Banner {
	var items []bannerItem
	add := func(class int, source bool, text string) { items = append(items, bannerItem{class, source, text}) }

	for _, a := range m.Apps.Val {
		switch a.Health {
		case Down:
			add(1, false, a.Name+" is down")
		case Unknown:
			add(2, false, a.Name+" status is unknown")
		case Stale:
			add(3, false, a.Name+" is stale")
		case Degraded:
			add(4, false, a.Name+" is starting")
		}
	}
	if m.Apps.Err != "" {
		add(2, true, "the apps list")
	}
	for _, p := range m.Platform.Val {
		switch p.Health {
		case Down:
			add(1, false, p.Name+" is down")
		case Unknown:
			add(2, false, p.Name+" status is unknown")
		case Stale:
			add(3, false, p.Name+" is stale")
		}
	}
	switch {
	case m.BackupNever:
	case m.Backup.Err != "":
		add(2, true, "backup status")
	case m.Backup.Val.Last.Result != "ok":
		add(1, false, "the last backup failed")
	case m.Backup.Val.Health == Down:
		add(1, false, fmt.Sprintf("no backup in over %d hours", int(BackupStale.Hours())))
	}
	if m.Memory.Err != "" && m.HostOK {
		add(2, true, "host memory")
	} else if m.Memory.Err == "" && m.Memory.Val.High {
		add(4, false, fmt.Sprintf("memory is at %d%%", displayMemPct(m.Memory.Val)))
	}
	if m.Jobs.Err != "" && !m.JobsNever {
		add(2, true, "job history")
	}
	if m.RunsErr != "" {
		add(2, true, "job run history")
	}
	// Stable sort by class keeps the fixed sub-order inside a class.
	for i := 1; i < len(items); i++ {
		for j := i; j > 0 && items[j].class < items[j-1].class; j-- {
			items[j], items[j-1] = items[j-1], items[j]
		}
	}

	emptyRegistry := m.AppsListOK && len(m.Apps.Val) == 0
	switch {
	case m.Stale:
		d := "The collector last ran " + timeTok(m.CollectedAt, fmtHMS) + ". Health shown below may be out of date."
		if m.CollectedAt.IsZero() {
			d = "The collector's snapshot could not be read. Health shown below may be out of date."
		}
		return Banner{Class: "warn", Headline: "Data is stale.", Detail: d}
	case len(items) > 0:
		onlySource := true
		names := make([]string, 0, len(items))
		for _, it := range items {
			onlySource = onlySource && it.source
			names = append(names, it.text)
		}
		if onlySource {
			head := fmt.Sprintf("%d data sources could not be read.", len(items))
			if len(items) == 1 {
				head = "1 data source could not be read."
			}
			d := "Other sections are still current."
			if emptyRegistry {
				d += " No apps are registered."
			}
			return Banner{Class: "warn", Headline: head, Detail: d}
		}
		head := fmt.Sprintf("%d things need attention.", len(items))
		if len(items) == 1 {
			head = "1 thing needs attention."
		}
		for i, it := range items {
			if it.source {
				names[i] = it.text + " could not be read"
			}
		}
		d := cleanText(strings.Join(names, "; ")) + "."
		if emptyRegistry {
			d += " No apps are registered."
		}
		return Banner{Class: "warn", Headline: head, Detail: d}
	case emptyRegistry:
		return Banner{Class: "ok", Headline: "Nothing to show yet.", Detail: "No apps are registered."}
	}
	backup := "backups current"
	if m.BackupNever {
		backup = "no backup yet"
	}
	return Banner{Class: "ok", Headline: "All systems healthy.",
		Detail: fmt.Sprintf("%s, %s, memory ok.", plural(len(m.Apps.Val), "app", "apps"), backup)}
}
