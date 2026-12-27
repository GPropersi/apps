package app

import (
	"bytes"
	"encoding/json"
	"os"
	"strings"
	"testing"
	"time"
	_ "time/tzdata"
	"unicode/utf16"
)

type logicalDayVector struct {
	Instant   string `json:"instant"`
	Zone      string `json:"zone"`
	DayEndsAt int    `json:"dayEndsAt"`
	Want      string `json:"want"`
}

type weekStartVector struct {
	Day   string `json:"day"`
	Start string `json:"start"`
	Want  string `json:"want"`
}

type dayVectors struct {
	Note       string             `json:"note"`
	LogicalDay []logicalDayVector `json:"logicalDay"`
	WeekStart  []weekStartVector  `json:"weekStart"`
	NoteBytes  []noteBytesVector  `json:"noteBytes"`
	TintIndex  []struct {
		Name string `json:"name"`
		Want int    `json:"want"`
	} `json:"tintIndex"`
}

type noteBytesVector struct {
	Name  string `json:"name"`
	Text  string `json:"text"`
	Bytes int    `json:"bytes"`
	Valid bool   `json:"valid"`
}

func loadVectors(t *testing.T) dayVectors {
	t.Helper()
	raw, err := os.ReadFile("../../testdata/date-vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	var v dayVectors
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields() // a section without a consumer, or a misspelled key, fails here
	if err := dec.Decode(&v); err != nil {
		t.Fatalf("date-vectors.json: %v", err)
	}
	if len(v.LogicalDay) == 0 || len(v.WeekStart) == 0 || len(v.NoteBytes) == 0 || len(v.TintIndex) == 0 {
		t.Fatal("date-vectors.json has an empty section")
	}
	return v
}

func TestLogicalDayVectors(t *testing.T) {
	for _, c := range loadVectors(t).LogicalDay {
		at, err := time.Parse(time.RFC3339, c.Instant)
		if err != nil {
			t.Fatal(err)
		}
		loc, err := loadZone(c.Zone)
		if err != nil {
			t.Fatal(err)
		}
		if got := LogicalDay(at, loc, c.DayEndsAt).String(); got != c.Want {
			t.Errorf("LogicalDay(%s, %s, %d) = %s, want %s", c.Instant, c.Zone, c.DayEndsAt, got, c.Want)
		}
	}
}

func TestWeekStartVectors(t *testing.T) {
	for _, c := range loadVectors(t).WeekStart {
		d, err := ParseDay(c.Day)
		if err != nil {
			t.Fatal(err)
		}
		start, err := parseWeekStart(c.Start)
		if err != nil {
			t.Fatal(err)
		}
		if got := WeekStart(d, start).String(); got != c.Want {
			t.Errorf("WeekStart(%s, %s) = %s, want %s", c.Day, c.Start, got, c.Want)
		}
	}
}

func TestParseDayRejectsMalformedAndImpossible(t *testing.T) {
	for _, s := range []string{"", "not a date", "2026-02-30", "2027-02-29", "2026-13-01", "2026-1-1", "26-01-01", "2026-01-01T00:00:00Z", " 2026-01-01"} {
		if _, err := ParseDay(s); err == nil {
			t.Errorf("ParseDay(%q) accepted", s)
		}
	}
	d, err := ParseDay("2028-02-29")
	if err != nil || d != (Day{2028, time.February, 29}) {
		t.Errorf("ParseDay(2028-02-29) = %v, %v", d, err)
	}
	if d.String() != "2028-02-29" {
		t.Errorf("String = %s", d)
	}
}

func TestParseWeekStart(t *testing.T) {
	for _, s := range []string{"", "Monday", "SUNDAY", "tuesday"} {
		if _, err := parseWeekStart(s); err == nil {
			t.Errorf("parseWeekStart(%q) accepted", s)
		}
	}
	if got, err := parseWeekStart("sunday"); err != nil || got != WeekStartSunday {
		t.Errorf("sunday = %q, %v", got, err)
	}
	if got, err := parseWeekStart("monday"); err != nil || got != WeekStartMonday {
		t.Errorf("monday = %q, %v", got, err)
	}
}

func TestAddDaysAndWeekday(t *testing.T) {
	cases := []struct {
		from string
		n    int
		want string
	}{
		{"2026-01-31", 1, "2026-02-01"},
		{"2026-12-31", 1, "2027-01-01"},
		{"2027-01-01", -1, "2026-12-31"},
		{"2028-02-28", 1, "2028-02-29"},
		{"2028-02-29", 1, "2028-03-01"},
		{"2027-02-28", 1, "2027-03-01"},
		{"2028-03-01", -1, "2028-02-29"},
		{"2026-12-24", 0, "2026-12-24"},
		{"2026-12-24", 400, "2028-01-28"},
	}
	for _, c := range cases {
		d, err := ParseDay(c.from)
		if err != nil {
			t.Fatal(err)
		}
		if got := d.AddDays(c.n).String(); got != c.want {
			t.Errorf("%s.AddDays(%d) = %s, want %s", c.from, c.n, got, c.want)
		}
	}
	wd := map[string]time.Weekday{
		"2026-12-24": time.Thursday, "2026-12-27": time.Sunday, "2026-12-21": time.Monday, "2028-02-29": time.Tuesday,
	}
	for s, want := range wd {
		d, err := ParseDay(s)
		if err != nil {
			t.Fatal(err)
		}
		if d.Weekday() != want {
			t.Errorf("%s weekday = %v, want %v", s, d.Weekday(), want)
		}
	}
}

func TestLoadZone(t *testing.T) {
	for _, s := range []string{"", "Local", "Not/AZone", "america/new_york", " America/New_York", " ", strings.Repeat("A", 65)} {
		if _, err := loadZone(s); err == nil {
			t.Errorf("loadZone(%q) accepted", s)
		}
	}
	if _, err := loadZone("America/New_York"); err != nil {
		t.Errorf("loadZone(America/New_York): %v", err)
	}
}

func TestValidDayEndsAt(t *testing.T) {
	for n := 0; n <= 6; n++ {
		if !validDayEndsAt(n) {
			t.Errorf("validDayEndsAt(%d) = false", n)
		}
	}
	for _, n := range []int{-1, 7} {
		if validDayEndsAt(n) {
			t.Errorf("validDayEndsAt(%d) = true", n)
		}
	}
}

func TestLogicalDayOutOfRangeFollowsTheRuleLiterally(t *testing.T) {
	loc, err := loadZone("America/Los_Angeles")
	if err != nil {
		t.Fatal(err)
	}
	at := func(h, m int) time.Time { return time.Date(2026, 12, 24, h, m, 0, 0, loc) }
	if got := LogicalDay(at(6, 30), loc, 7).String(); got != "2026-12-23" {
		t.Errorf("7 at 06:30 = %s, want 2026-12-23", got)
	}
	if got := LogicalDay(at(7, 0), loc, 7).String(); got != "2026-12-24" {
		t.Errorf("7 at 07:00 = %s, want 2026-12-24", got)
	}
	if got := LogicalDay(at(0, 30), loc, -1).String(); got != "2026-12-24" {
		t.Errorf("-1 at 00:30 = %s, want 2026-12-24", got)
	}
}

// tintIndexRef is the reference for the avatar tint (web/src/colors.ts must agree): h = h*31 + code over the
// UTF-16 units of the name, unsigned 32-bit, index h % 6. The fixture rows are checked against it here, so a row
// computed by another rule fails this test rather than the web test. Test code only: Done has no production tintIndex.
func tintIndexRef(name string) int {
	var h uint32
	for _, u := range utf16.Encode([]rune(name)) {
		h = h*31 + uint32(u)
	}
	return int(h % 6)
}

func TestTintIndexVectorsMatchTheStatedHash(t *testing.T) {
	for _, c := range loadVectors(t).TintIndex {
		if got := tintIndexRef(c.Name); got != c.Want {
			t.Errorf("tintIndex(%q) = %d, fixture says %d", c.Name, got, c.Want)
		}
	}
}
