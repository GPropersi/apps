package app

import (
	"fmt"
	"time"
)

const maxZoneNameLen = 64

// Day is a civil calendar date (no time, no zone).
type Day struct {
	Year  int
	Month time.Month
	Day   int
}

// ParseDay parses a strict YYYY-MM-DD civil date and rejects impossible dates.
func ParseDay(s string) (Day, error) {
	t, err := time.Parse("2006-01-02", s)
	if err != nil {
		return Day{}, fmt.Errorf("invalid day %q: %w", s, err)
	}
	return Day{Year: t.Year(), Month: t.Month(), Day: t.Day()}, nil
}

func (d Day) utc() time.Time {
	return time.Date(d.Year, d.Month, d.Day, 0, 0, 0, 0, time.UTC)
}

func dayOf(t time.Time) Day {
	return Day{Year: t.Year(), Month: t.Month(), Day: t.Day()}
}

// String is the ISO form YYYY-MM-DD.
func (d Day) String() string {
	return fmt.Sprintf("%04d-%02d-%02d", d.Year, int(d.Month), d.Day)
}

// AddDays returns the day n calendar days later (earlier when n is negative).
func (d Day) AddDays(n int) Day { return dayOf(d.utc().AddDate(0, 0, n)) }

// Weekday is the day's weekday.
func (d Day) Weekday() time.Weekday { return d.utc().Weekday() }

// validDayEndsAt reports whether n is in the day_ends_at column's range, 0-6.
func validDayEndsAt(n int) bool { return n >= 0 && n <= 6 }

// LogicalDay is the day an instant counts toward: the local date in loc, minus one day when the local wall-clock hour
// is before dayEndsAt. It compares wall-clock hours and never subtracts hours from the instant, so DST changes cannot
// skew it. It does not validate dayEndsAt (callers use validDayEndsAt): 7 treats local hours 0-6 as the previous day
// and a negative value never does.
func LogicalDay(instant time.Time, loc *time.Location, dayEndsAt int) Day {
	local := instant.In(loc)
	d := dayOf(local)
	if local.Hour() < dayEndsAt {
		return d.AddDays(-1)
	}
	return d
}

// WeekStartDay is the first day of a person's week.
type WeekStartDay string

const (
	WeekStartMonday WeekStartDay = "monday"
	WeekStartSunday WeekStartDay = "sunday"
)

// parseWeekStart accepts exactly "monday" and "sunday"; anything else is an error, never a default.
func parseWeekStart(s string) (WeekStartDay, error) {
	switch WeekStartDay(s) {
	case WeekStartMonday:
		return WeekStartMonday, nil
	case WeekStartSunday:
		return WeekStartSunday, nil
	}
	return "", fmt.Errorf("invalid week start %q", s)
}

// WeekStart is the first day of the week containing d. Callers get start from parseWeekStart; an unknown value
// returns d unchanged rather than guessing a week start.
func WeekStart(d Day, start WeekStartDay) Day {
	wd := int(d.Weekday()) // Sunday 0
	switch start {
	case WeekStartMonday:
		return d.AddDays(-((wd + 6) % 7))
	case WeekStartSunday:
		return d.AddDays(-wd)
	}
	return d
}

// loadZone resolves an IANA zone name: it rejects an empty name, one over 64 bytes and "Local" (time.LoadLocation
// accepts "" as UTC and "Local" as the host zone, neither is a person's zone). Matching is case-sensitive.
func loadZone(name string) (*time.Location, error) {
	if name == "" || len(name) > maxZoneNameLen || name == "Local" {
		return nil, fmt.Errorf("invalid time zone %q", name)
	}
	return time.LoadLocation(name)
}
