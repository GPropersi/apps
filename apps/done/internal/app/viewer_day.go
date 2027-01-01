package app

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"strconv"
	"time"

	"github.com/gpropersi/apps/apps/done/internal/app/db"
)

// viewerClock is the viewer's resolved settings and logical day: what every read and write computes "today" from.
type viewerClock struct {
	settings  db.UserSetting
	isDefault bool
	today     Day
	weekStart WeekStartDay
}

// viewerDay resolves the viewer's logical day and week start at now. A bad stored zone or week start is an error
// (the callers answer 500 internal), never a silent default.
func viewerDay(ctx context.Context, q db.Querier, email string, now time.Time) (viewerClock, error) {
	settings, isDefault, err := loadSettings(ctx, q, email)
	if err != nil {
		return viewerClock{}, err
	}
	loc, err := loadZone(settings.TimeZone)
	if err != nil {
		return viewerClock{}, fmt.Errorf("stored time zone: %w", err)
	}
	weekStart, err := parseWeekStart(settings.WeekStart)
	if err != nil {
		return viewerClock{}, fmt.Errorf("stored week start: %w", err)
	}
	return viewerClock{settings: settings, isDefault: isDefault, today: LogicalDay(now, loc, int(settings.DayEndsAt)),
		weekStart: weekStart}, nil
}

var monthParamRE = regexp.MustCompile(`^[0-9]{4}-[0-9]{2}$`)

var errInvalidMonth = errors.New("invalid month")

// parseMonth reads the ?month=YYYY-MM parameter: strict shape, year 2000-2100, month 01-12. An empty value means
// absent and gives the month of today.
func parseMonth(s string, today Day) (year int, month time.Month, err error) {
	if s == "" {
		return today.Year, today.Month, nil
	}
	if !monthParamRE.MatchString(s) {
		return 0, 0, errInvalidMonth
	}
	y, _ := strconv.Atoi(s[:4])
	m, _ := strconv.Atoi(s[5:])
	if y < 2000 || y > 2100 || m < 1 || m > 12 {
		return 0, 0, errInvalidMonth
	}
	return y, time.Month(m), nil
}
