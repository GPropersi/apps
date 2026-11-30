package main

import (
	"fmt"
	"sort"
	"strconv"
	"strings"
	"time"
)

// alerts.tsv is the alerter's only persisted state: keyed rows `<kind>\t<key>\t<field>\t<value>`.
//
//	app       <name>  alerted|bad                          per registered app
//	service   <rule>  alerted|bad                          postgres, redis, platform-status, docker-unknown, postgres-unknown, redis-unknown
//	memory    memory  alerted|bad
//	collector collector alerted | last_collected_at
//	runner    runner  alerted|bad
//	backup    backup  alerted | last_ok_end | first_seen
//	page      page    alerted|bad
//	alerter   heartbeat at                                 rewritten every tick, read by `status healthcheck alerter`
//
// A missing file is an empty state. A corrupt one (a truncated or malformed row, an unknown kind, key or field, a
// non-numeric counter, a duplicate row) is an error from ParseAlertState: the caller logs the reason (naming the
// file, never printing its content), starts with an empty state and keeps running, which restarts the clocks and
// counters (a delayed alert, never a false recovery).

// maxBadCounter bounds a persisted counter (the largest real value is a few samples).
const maxBadCounter = 1000

// maxStateBytes bounds alerts.tsv (a few hundred apps at most); a larger file is corrupt.
const maxStateBytes = 1 << 20

// ruleKind maps a Rules key to its alerts.tsv kind.
func ruleKind(key string) (string, bool) {
	switch key {
	case rulePostgres, ruleRedis, rulePostgresUnknown, ruleRedisUnknown, ruleStatusDown, ruleDockerUnknown:
		return "service", true
	case ruleMemory, ruleCollector, ruleRunner, ruleBackup, rulePage:
		return key, true
	}
	return "", false
}

func b01(b bool) string {
	if b {
		return "1"
	}
	return "0"
}

// Marshal renders the state as alerts.tsv content, rows sorted so the file is deterministic.
func (s AlertState) Marshal() []byte {
	var rows []string
	add := func(kind, key, field, value string) {
		rows = append(rows, strings.Join([]string{kind, key, field, value}, "\t"))
	}
	ts := func(kind, key, field string, t time.Time) {
		if !t.IsZero() {
			add(kind, key, field, t.UTC().Format(time.RFC3339))
		}
	}
	rs := func(kind, key string, r RuleState) {
		add(kind, key, "alerted", b01(r.Alerted))
		add(kind, key, "bad", strconv.Itoa(r.Bad))
	}
	for name, r := range s.Apps {
		rs("app", name, r)
	}
	for key, r := range s.Rules {
		if kind, ok := ruleKind(key); ok {
			rs(kind, key, r)
		}
	}
	ts("collector", ruleCollector, "last_collected_at", s.LastCollectedAt)
	ts("backup", ruleBackup, "last_ok_end", s.LastOKEnd)
	ts("backup", ruleBackup, "first_seen", s.FirstSeen)
	ts("alerter", "heartbeat", "at", s.Heartbeat)
	sort.Strings(rows)
	if len(rows) == 0 {
		return nil
	}
	return []byte(strings.Join(rows, "\n") + "\n")
}

// ParseAlertState parses alerts.tsv content. Empty content (or nil, a missing file) is an empty state.
func ParseAlertState(data []byte) (AlertState, error) {
	s := AlertState{Apps: map[string]RuleState{}, Rules: map[string]RuleState{}}
	if len(data) > maxStateBytes {
		return s, fmt.Errorf("alerts.tsv: file too large")
	}
	seen := map[string]bool{}
	for i, line := range splitLines(data) {
		c := strings.Split(line, "\t")
		if len(c) != 4 {
			return AlertState{Apps: map[string]RuleState{}, Rules: map[string]RuleState{}}, fmt.Errorf("alerts.tsv line %d: want 4 columns, have %d", i+1, len(c))
		}
		if err := s.applyRow(c[0], c[1], c[2], c[3], seen); err != nil {
			return AlertState{Apps: map[string]RuleState{}, Rules: map[string]RuleState{}}, fmt.Errorf("alerts.tsv line %d: %w", i+1, err)
		}
	}
	return s, nil
}

func (s *AlertState) applyRow(kind, key, field, value string, seen map[string]bool) error {
	id := kind + "\t" + key + "\t" + field
	if seen[id] {
		return fmt.Errorf("duplicate row")
	}
	seen[id] = true
	setTime := func(dst *time.Time) error {
		t, err := parseTime(value, false)
		if err != nil {
			return fmt.Errorf("%s is not a UTC time", field) // never echo the value: the file's content stays out of logs
		}
		*dst = t
		return nil
	}
	setRule := func(m map[string]RuleState) error {
		r := m[key]
		switch field {
		case "alerted":
			switch value {
			case "0":
				r.Alerted = false
			case "1":
				r.Alerted = true
			default:
				return fmt.Errorf("alerted is not 0 or 1")
			}
		case "bad":
			n, err := strconv.Atoi(value)
			if err != nil || n < 0 || n > maxBadCounter {
				return fmt.Errorf("bad counter is not a small number")
			}
			r.Bad = n
		default:
			return fmt.Errorf("unknown field")
		}
		m[key] = r
		return nil
	}
	switch kind {
	case "app":
		if !appNameRE.MatchString(key) {
			return fmt.Errorf("invalid app name")
		}
		return setRule(s.Apps)
	case "alerter":
		if key != "heartbeat" || field != "at" {
			return fmt.Errorf("unknown alerter row")
		}
		return setTime(&s.Heartbeat)
	case "collector":
		if key == ruleCollector && field == "last_collected_at" {
			return setTime(&s.LastCollectedAt)
		}
	case "backup":
		if key == ruleBackup && field == "last_ok_end" {
			return setTime(&s.LastOKEnd)
		}
		if key == ruleBackup && field == "first_seen" {
			return setTime(&s.FirstSeen)
		}
	}
	if k, ok := ruleKind(key); !ok || k != kind {
		return fmt.Errorf("unknown kind or key")
	}
	return setRule(s.Rules)
}
