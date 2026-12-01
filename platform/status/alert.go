package main

import (
	"fmt"
	"sort"
	"time"
)

// Rule keys in AlertState.Rules.
const (
	ruleDockerUnknown   = "docker-unknown"
	rulePostgres        = "postgres"
	ruleRedis           = "redis"
	rulePostgresUnknown = "postgres-unknown"
	ruleRedisUnknown    = "redis-unknown"
	ruleStatusDown      = "platform-status"
	ruleMemory          = "memory"
	ruleCollector       = "collector"
	ruleRunner          = "runner"
	ruleBackup          = "backup"
	rulePage            = "page"
)

// alertPrefix starts every alert message.
const alertPrefix = "platform-status: "

// RuleState is the persisted state of one rule: whether it is in the alerted state and how many consecutive bad
// samples it has seen.
type RuleState struct {
	Alerted bool
	Bad     int
}

// AlertState is everything the alerter persists (alerts.tsv, see alertstate.go).
type AlertState struct {
	Apps            map[string]RuleState // per registered app
	Rules           map[string]RuleState // the rule* keys
	LastCollectedAt time.Time            // the collected_at last counted as a sample
	LastOKEnd       time.Time            // end of the last backup run seen with result ok
	FirstSeen       time.Time            // when the backup source was first observed
	Heartbeat       time.Time            // rewritten every tick; read by `status healthcheck alerter`
}

func (s AlertState) clone() AlertState {
	c := s
	c.Apps = make(map[string]RuleState, len(s.Apps))
	for k, v := range s.Apps {
		c.Apps[k] = v
	}
	c.Rules = make(map[string]RuleState, len(s.Rules))
	for k, v := range s.Rules {
		c.Rules[k] = v
	}
	return c
}

// Alert is one message to send: one per state change, never collapsed.
type Alert struct {
	Rule     string // rule key, or "app"
	Key      string // the app name for per-app rules, else the rule key
	Recovery bool
	Message  string    // already prefixed with "platform-status: "
	At       time.Time // the tick's now (the state-change time), set by the alerter before sending; the idempotency key uses it
}

type verdict int

const (
	vNeutral verdict = iota // not a sample of this rule: the counter restarts, the alerted flag stays
	vBad
	vGood
)

type evaluator struct {
	state  AlertState
	alerts []Alert
}

// step applies one sample to a rule. need bad samples in a row enter the alerted state (one alert); a good sample
// while alerted recovers (one recovery); a good sample never alerted sends nothing; neutral restarts the counter
// only.
func (e *evaluator) step(set map[string]RuleState, rule, key string, v verdict, need int, badMsg, goodMsg string) {
	rs, had := set[key]
	switch v {
	case vBad:
		if rs.Bad < need {
			rs.Bad++
		}
		if rs.Bad >= need && !rs.Alerted {
			rs.Alerted = true
			e.alerts = append(e.alerts, Alert{Rule: rule, Key: key, Message: alertPrefix + badMsg})
		}
	case vGood:
		if rs.Alerted {
			e.alerts = append(e.alerts, Alert{Rule: rule, Key: key, Recovery: true, Message: alertPrefix + goodMsg})
		}
		rs = RuleState{}
	case vNeutral:
		rs.Bad = 0
	}
	if rs == (RuleState{}) {
		if had {
			delete(set, key)
		}
		return
	}
	set[key] = rs
}

func (e *evaluator) rule(key string, v verdict, need int, badMsg, goodMsg string) {
	e.step(e.state.Rules, key, key, v, need, badMsg, goodMsg)
}

// Evaluate applies the alert rules to one model at now and returns the next state and the alerts to send. prev is
// never modified. The clock is injected (now), so tests drive time explicitly.
//
// Counting bases: rules fed by the collector snapshot (apps, Postgres, Redis, unknown sources, memory, platform-status)
// count one sample per new collected_at and freeze entirely while the snapshot is stale. The collector, runner and
// backup rules compare against now, and the page /healthz rule counts evaluation ticks. A fresh sample that skips the
// Postgres, Redis, platform-status and per-app rules (docker unknown or a services source error) counts as neutral
// for them: their Bad counters restart and Alerted is kept, so alerts need consecutive bad samples.
func Evaluate(prev AlertState, m Model, now time.Time) (AlertState, []Alert) {
	e := &evaluator{state: prev.clone()}
	s := &e.state
	s.Heartbeat = now.UTC()

	// Rules that read their own files or the clock run on every tick, whatever the snapshot's age.
	staleMsg := "collector stale (no fresh snapshot)"
	if m.StaleReason != "" {
		staleMsg = "collector stale (" + m.StaleReason + ")"
	}
	e.rule(ruleCollector, boolVerdict(m.Stale), 1, staleMsg, "collector recovered (fresh snapshots again)")

	runnerMsg := "jobs runner stale (runner.tsv unreadable)"
	if m.RunnerErr == "" {
		runnerMsg = fmt.Sprintf("jobs runner stale (no heartbeat for %ds)", int(now.Sub(m.Runner.HeartbeatAt).Seconds()))
	}
	e.rule(ruleRunner, boolVerdict(m.runnerStaleAt(now)), 1, runnerMsg, "jobs runner recovered")

	e.backup(m, now)

	switch m.PageHealthz {
	case PageFail:
		e.rule(rulePage, vBad, HealthzSamples, "status page /healthz is failing", "status page /healthz recovered")
	case PageOK:
		e.rule(rulePage, vGood, HealthzSamples, "", "status page /healthz recovered")
	}

	// Collector-fed rules: a new collected_at on a fresh snapshot is one sample; a stale snapshot freezes them.
	if !m.Stale && !m.CollectedAt.Equal(s.LastCollectedAt) {
		e.collectorFed(m)
		s.LastCollectedAt = m.CollectedAt
	}
	return e.state, e.alerts
}

func boolVerdict(bad bool) verdict {
	if bad {
		return vBad
	}
	return vGood
}

func (e *evaluator) backup(m Model, now time.Time) {
	s := &e.state
	if s.FirstSeen.IsZero() {
		s.FirstSeen = now.UTC()
	}
	// An ok end far in the future (clock skew or a bad file) is ignored: it would silence the alert until then.
	if m.LastRunErr == "" && m.LastRun.Result == "ok" && m.LastRun.End.After(s.LastOKEnd) && !m.LastRun.End.After(now.Add(SnapshotStale)) {
		s.LastOKEnd = m.LastRun.End
	}
	origin := s.LastOKEnd
	what := "last ok"
	if origin.IsZero() {
		origin, what = s.FirstSeen, "first seen"
	}
	// Exactly BackupStale does not alert; just over does. A failed last run is Down on the page only: backup alerts
	// for its own failures already.
	age := now.Sub(origin)
	e.rule(ruleBackup, boolVerdict(age > BackupStale), 1,
		fmt.Sprintf("no successful backup in %dh (%s %s)", int(BackupStale.Hours()), what, origin.UTC().Format(time.RFC3339)),
		"backup succeeded again")
}

func (e *evaluator) collectorFed(m Model) {
	s := &e.state

	// Unknown sources and service down rules.
	if m.ServicesErr == "" {
		e.rule(ruleDockerUnknown, boolVerdict(m.DockerUnknown), UnknownSamples,
			"docker unknown (container state could not be read)", "docker readable again")
		// One outage, one alert: while docker is unknown the Postgres, Redis and platform-status rules are not judged.
		if !m.DockerUnknown {
			e.serviceRules(m, SvcPostgres, "Postgres", rulePostgres, rulePostgresUnknown)
			e.serviceRules(m, SvcRedis, "Redis", ruleRedis, ruleRedisUnknown)
			if r, ok := m.service(SvcStatus); ok {
				e.rule(ruleStatusDown, stateVerdict(r.State), DownSamples,
					"platform-status container is down ("+r.Detail+")", "platform-status container recovered")
			}
		}
	}
	// A skipped sample is not a bad one: feed neutral so Bad restarts (Alerted is kept) and "N in a row" stays true.
	if m.ServicesErr != "" || m.DockerUnknown {
		for _, k := range []string{rulePostgres, rulePostgresUnknown, ruleRedis, ruleRedisUnknown, ruleStatusDown} {
			e.rule(k, vNeutral, 1, "", "")
		}
	}

	e.memory(m)

	// Per-app rules need a parsed list; a source error freezes them and prunes nothing.
	if !m.AppsListOK {
		return
	}
	present := make(map[string]bool, len(m.Apps.Val))
	for _, a := range m.Apps.Val {
		present[a.Name] = true
	}
	var gone []string
	for name := range s.Apps {
		if !present[name] {
			gone = append(gone, name)
		}
	}
	sort.Strings(gone)
	for _, name := range gone {
		if s.Apps[name].Alerted {
			e.alerts = append(e.alerts, Alert{Rule: "app", Key: name,
				Message: alertPrefix + name + " no longer registered (was down)"})
		}
		delete(s.Apps, name)
	}
	skipApps := m.DockerUnknown || m.ServicesErr != ""
	names := make([]AppView, len(m.Apps.Val))
	copy(names, m.Apps.Val)
	sort.Slice(names, func(i, j int) bool { return names[i].Name < names[j].Name })
	for _, a := range names {
		v := vNeutral
		switch {
		case a.Health == Down: // RowHealth never returns Down for a "-" state
			v = vBad
		case a.Health == Healthy:
			v = vGood
		}
		if skipApps {
			v = vNeutral // docker or services state unknown: restart the counter, keep Alerted
		}
		e.step(s.Apps, "app", a.Name, v, DownSamples, a.Name+" is down ("+downReason(a)+")", a.Name+" recovered")
	}
}

func downReason(a AppView) string {
	switch {
	case a.State == "absent":
		return "no container"
	case a.State != "running":
		return "container " + a.State
	case a.DockerHealth == "unhealthy":
		return "container unhealthy"
	}
	return "health check failed"
}

func stateVerdict(state string) verdict {
	switch state {
	case SvcDown:
		return vBad
	case SvcUp:
		return vGood
	}
	return vNeutral // "-" is docker or the source unknown, never down
}

func (e *evaluator) serviceRules(m Model, name, label, downKey, unknownKey string) {
	r, ok := m.service(name)
	if !ok { // a parsed services.tsv that lacks the row: the source is unknown (fail closed), never skipped
		r = ServiceRow{Name: name, State: SvcUnknown, Detail: "no row"}
	}
	e.rule(downKey, stateVerdict(r.State), DownSamples, label+" is down ("+r.Detail+")", label+" recovered")
	e.rule(unknownKey, boolVerdict(r.State == SvcUnknown), UnknownSamples,
		label+" unknown (state could not be read)", label+" readable again")
}

func (e *evaluator) memory(m Model) {
	if !m.Memory.OK() {
		e.rule(ruleMemory, vNeutral, MemAlertSamples, "", "")
		return
	}
	pct := m.Memory.Val.UsedPct
	v := vNeutral // between the two thresholds: no flapping
	switch {
	case m.memAbove(MemAlertPct):
		v = vBad
	case m.memBelow(MemClearPct):
		v = vGood
	}
	e.rule(ruleMemory, v, MemAlertSamples,
		fmt.Sprintf("host memory high (%.0f%% used, alert above %d%%)", pct, MemAlertPct),
		fmt.Sprintf("host memory back to normal (%.0f%% used)", pct))
}
