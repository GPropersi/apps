package app

import (
	"log/slog"
	"strings"
	"time"

	"github.com/gpropersi/apps/apps/birthdays/internal/platform"
)

const maxZoneNameLen = 64

// validZone trims the IANA zone name and reports whether it is usable. It rejects an empty name, one longer than 64
// bytes and "Local" (time.LoadLocation accepts "" as UTC and "Local" as the host zone, neither is a person's zone), then
// accepts only a name time.LoadLocation resolves. Matching is case-sensitive. The trimmed name is what gets stored.
func validZone(name string) (string, bool) {
	name = strings.TrimSpace(name)
	if name == "" || len(name) > maxZoneNameLen || name == "Local" {
		return "", false
	}
	if _, err := time.LoadLocation(name); err != nil {
		return "", false
	}
	return name, true
}

// scheduleToday is today's date on the platform's Pacific schedule clock. It returns the platform.ScheduleZone error
// unchanged.
func scheduleToday(now time.Time) (Date, error) {
	zone, err := platform.ScheduleZone()
	if err != nil {
		return Date{}, err
	}
	return DateOf(now.In(zone)), nil
}

// viewerClock is the viewer's local date and hour at the instant now.
func viewerClock(now time.Time, loc *time.Location) (today Date, hour int) {
	local := now.In(loc)
	return DateOf(local), local.Hour()
}

// reminderDue reports whether a reminder due on remindOn is deliverable at the viewer's local today and hour: a remindOn
// before today is a catch-up (always due, the caller bounds it by scanWindowDays), and remindOn == today waits for the
// local hour to reach sendHour. A DST gap hour therefore sends at the next real hour.
func reminderDue(remindOn, today Date, hour, sendHour int) bool {
	if remindOn.Before(today) {
		return true
	}
	return remindOn == today && hour >= sendHour
}

// zoneCache loads each distinct zone name once per job run. An unusable stored name falls back to the platform Pacific
// zone and logs a warning once per run per user.
type zoneCache struct {
	log       *slog.Logger
	locs      map[string]*time.Location
	warned    map[int64]bool
	fallbacks int // users that fell back, counted once each
}

func newZoneCache(log *slog.Logger) *zoneCache {
	return &zoneCache{log: log, locs: map[string]*time.Location{}, warned: map[int64]bool{}}
}

// get returns the zone for a stored name, or the Pacific fallback (and the fallback's own error, if it cannot load).
func (z *zoneCache) get(userID int64, name string) (*time.Location, error) {
	if loc, ok := z.locs[name]; ok {
		if loc != nil {
			return loc, nil
		}
	} else {
		var loc *time.Location
		if n, ok := validZone(name); ok && n == name {
			loc, _ = time.LoadLocation(name)
		}
		z.locs[name] = loc
		if loc != nil {
			return loc, nil
		}
	}
	if !z.warned[userID] {
		z.warned[userID] = true
		z.fallbacks++
		z.log.Warn("reminder zone invalid, using fallback", "user_id", userID, "zone", name)
	}
	return platform.ScheduleZone()
}
