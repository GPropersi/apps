package main

import (
	"strings"
	"testing"
)

func cols(n int) string {
	c := make([]string, n)
	for i := range c {
		c[i] = "x"
	}
	c[0] = "web"
	return strings.Join(c, "\t") + "\n"
}

func TestParseAppsColumnCounts(t *testing.T) {
	for _, tc := range []struct {
		n    int
		fail bool
	}{{7, true}, {8, true}, {9, false}, {10, true}, {11, false}, {12, true}} {
		rows, err := ParseApps([]byte(cols(tc.n)))
		if tc.fail && err == nil {
			t.Errorf("%d columns: want a source error, got rows %v", tc.n, rows)
		}
		if !tc.fail && (err != nil || len(rows) != 1) {
			t.Errorf("%d columns: want one row, got %v, %v", tc.n, rows, err)
		}
	}
	rows, err := ParseApps([]byte(cols(9)))
	if err != nil || rows[0].DisplayName != "-" || rows[0].NotifsAppID != "-" {
		t.Errorf("9 columns must leave the Step 10 fields as '-': %+v %v", rows, err)
	}
}

func TestParseAppsRejects(t *testing.T) {
	for name, in := range map[string]string{
		"bad name":   strings.Replace(okApp("web"), "web", "We b", 1) + "\n",
		"empty line": okApp("web") + "\n\n",
		"duplicate":  okApp("web") + "\n" + okApp("web") + "\n",
	} {
		if _, err := ParseApps([]byte(in)); err == nil {
			t.Errorf("%s: want a source error", name)
		}
	}
	if rows, err := ParseApps(nil); err != nil || len(rows) != 0 {
		t.Errorf("an empty file is zero rows, got %v %v", rows, err)
	}
	// A non-numeric memory column is unknown, never a zero and never a source error.
	line := strings.Join([]string{"web", "running", "healthy", "ok", "v1", "t", "junk", "-", "h"}, "\t") + "\n"
	rows, err := ParseApps([]byte(line))
	if err != nil || rows[0].MemCurrent.OK || rows[0].MemCap.OK {
		t.Errorf("junk memory columns must read as unknown: %+v %v", rows, err)
	}
}

func TestParseHost(t *testing.T) {
	good := iso(t0) + "\t1000\t400\t5\t100\t3\n"
	h, err := ParseHost([]byte(good))
	if err != nil || !h.CollectedAt.Equal(t0) || h.AppCount.Val != 3 {
		t.Fatalf("good host.tsv: %+v %v", h, err)
	}
	if pct, ok := h.MemUsedPct(); !ok || pct != 60 {
		t.Errorf("used pct = %v %v, want 60", pct, ok)
	}
	for name, in := range map[string]string{
		"empty":         "",
		"five columns":  iso(t0) + "\t1\t1\t1\t1\n",
		"seven columns": iso(t0) + "\t1\t1\t1\t1\t1\t1\n",
		"two lines":     good + good,
		"local time":    "2026-11-28T14:00:00+01:00\t1\t1\t1\t1\t1\n",
		"no time":       "yesterday\t1\t1\t1\t1\t1\n",
		"negative":      iso(t0) + "\t-5\t1\t1\t1\t1\n",
		"plus sign":     iso(t0) + "\t+5\t1\t1\t1\t1\n",
		"word":          iso(t0) + "\tlots\t1\t1\t1\t1\n",
	} {
		if _, err := ParseHost([]byte(in)); err == nil {
			t.Errorf("%s: want an error", name)
		}
	}
	// A "-" memory never reads as 0% used.
	h, err = ParseHost([]byte(iso(t0) + "\t-\t-\t-\t-\t-\n"))
	if err != nil {
		t.Fatal(err)
	}
	if pct, ok := h.MemUsedPct(); ok {
		t.Errorf("unreadable memory read as %v%% used", pct)
	}
	h, _ = ParseHost([]byte(iso(t0) + "\t1000\t2000\t-\t-\t-\n")) // available above total: inconsistent
	if _, ok := h.MemUsedPct(); ok {
		t.Error("available above total must be unknown")
	}
}

func TestParseOtherSources(t *testing.T) {
	ok := iso(t0)
	cases := []struct {
		name  string
		parse func(string) error
		good  string
		bad   []string
	}{
		{"services", func(s string) error { _, e := ParseServices([]byte(s)); return e },
			"postgres\tup\tok\nredis\tdown\tx\n", []string{"postgres\tup\n", "nope\tup\tx\n", "postgres\tup\tx\npostgres\tup\tx\n"}},
		{"last-run", func(s string) error { _, e := ParseLastRun([]byte(s)); return e },
			ok + "\t" + ok + "\tok\t-\t-\n", []string{"", ok + "\t" + ok + "\tok\t-\n", ok + "\t" + ok + "\tmaybe\t-\t-\n", "x\t" + ok + "\tok\t-\t-\n"}},
		{"runner", func(s string) error { _, e := ParseRunner([]byte(s)); return e },
			ok + "\t" + ok + "\topen\tok\tok\tv1\n", []string{"", ok + "\t" + ok + "\topen\tok\tok\n", ok + "\t-\topen\tok\tok\tv1\n"}},
		{"jobs", func(s string) error { _, e := ParseJobs([]byte(s)); return e },
			"web\tnightly\t0 3 * * *\ttrue\tok\t" + ok + "\t" + ok + "\t" + ok + "\tenabled\n", []string{"web\tnightly\n", "web\tn\ts\tmaybe\tok\t-\t-\t-\tenabled\n"}},
		{"runs", func(s string) error { _, e := ParseRuns([]byte(s)); return e },
			"r1\tweb\tj\tcron\t" + ok + "\t" + ok + "\t" + ok + "\t5\tok\t200\t1\t-\n", []string{"r1\tweb\tj\n", "r1\tweb\tj\tcron\tnot-a-time\t-\t-\t5\tok\t200\t1\t-\n"}},
	}
	for _, c := range cases {
		if err := c.parse(c.good); err != nil {
			t.Errorf("%s: good input failed: %v", c.name, err)
		}
		for _, b := range c.bad {
			if err := c.parse(b); err == nil {
				t.Errorf("%s: want an error for %q", c.name, b)
			}
		}
	}
	// An unrecognised service state never reads as up.
	rows, err := ParseServices([]byte("postgres\tmaybe\tx\n"))
	if err != nil || rows[0].State != SvcUnknown {
		t.Errorf("unrecognised service state = %+v %v, want unknown", rows, err)
	}
}
