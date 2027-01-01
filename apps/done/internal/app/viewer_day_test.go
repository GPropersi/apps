package app

import (
	"testing"
	"time"
)

func TestParseMonth(t *testing.T) {
	today := Day{Year: 2026, Month: time.December, Day: 31}
	cases := []struct {
		in    string
		year  int
		month time.Month
		bad   bool
	}{
		{"2026-03", 2026, time.March, false},
		{"2000-01", 2000, time.January, false},
		{"2100-12", 2100, time.December, false},
		{"", 2026, time.December, false},
		{"2026-1", 0, 0, true},
		{"2026-13", 0, 0, true},
		{"2026-00", 0, 0, true},
		{"1999-12", 0, 0, true},
		{"2101-01", 0, 0, true},
		{"2026-03x", 0, 0, true},
		{"2026-03-01", 0, 0, true},
		{" 2026-03", 0, 0, true},
	}
	for _, c := range cases {
		y, m, err := parseMonth(c.in, today)
		if (err != nil) != c.bad {
			t.Errorf("parseMonth(%q) err = %v, want bad=%v", c.in, err, c.bad)
			continue
		}
		if !c.bad && (y != c.year || m != c.month) {
			t.Errorf("parseMonth(%q) = %d-%d, want %d-%d", c.in, y, m, c.year, c.month)
		}
	}
}
