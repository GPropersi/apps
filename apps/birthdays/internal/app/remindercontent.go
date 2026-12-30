package app

import (
	"time"

	"github.com/gpropersi/apps/apps/birthdays/internal/app/db"
)

// reminderContent is the one place a reminder's words and click link are built: the hourly job and the single-device
// test both call it, so a test shows exactly what the real reminder would.
func reminderContent(rc db.GetReminderContextRow, birthdayID int64, occ Date, days int, returnURL string) (title, body, url string) {
	title, body = reminderWording(rc.Name, rc.KindID, rc.KindName, reminderCount(yearPtr(rc.Year), rc.Yearly, occ), occ, days)
	return title, body, dateDetailURL(returnURL, birthdayID)
}

// zoneLookup resolves a viewer's stored zone name; *zoneCache satisfies it. A test fake can return an error.
type zoneLookup interface {
	get(userID int64, name string) (*time.Location, error)
}

// nextReminderOccurrence is the viewer's next occurrence of the date and the days until it, at instant now in the
// viewer's zone. ok is false when there is no future occurrence (a past one-off date); err is a zone lookup failure.
func nextReminderOccurrence(rc db.GetReminderContextRow, userID int64, now time.Time, zones zoneLookup) (occ Date, days int, ok bool, err error) {
	loc, err := zones.get(userID, rc.TimeZone)
	if err != nil {
		return Date{}, 0, false, err
	}
	today, _ := viewerClock(now, loc)
	occ, ok = NextOccurrence(rc.Month, rc.Day, yearPtr(rc.Year), rc.Yearly, today)
	if !ok {
		return Date{}, 0, false, nil
	}
	return occ, DaysUntil(today, occ), true, nil
}
