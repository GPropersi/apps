package app

import (
	"errors"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/birthdays/internal/app/db"
)

func samContext(yearly bool, year int16) db.GetReminderContextRow {
	return db.GetReminderContextRow{Name: "Sam Rivera", Month: 11, Day: 21, Year: pgtype.Int2{Int16: year, Valid: true},
		Yearly: yearly, KindID: kindBirthdayID, KindName: "Birthday", TimeZone: "UTC"}
}

type fakeZones struct {
	loc *time.Location
	err error
}

func (f fakeZones) get(int64, string) (*time.Location, error) { return f.loc, f.err }

func TestReminderContentMatchesTheRealReminder(t *testing.T) {
	rc := samContext(true, 1995)
	title, body, url := reminderContent(rc, 1, Date{2026, 11, 21}, 1, "https://dates.example.com/")
	if title != "Sam Rivera's birthday is tomorrow" || body != "Saturday, November 21 - turns 31" {
		t.Fatalf("wording = %q / %q", title, body)
	}
	if url != "https://dates.example.com/#/b/1" {
		t.Fatalf("url = %q", url)
	}
}

func TestReminderMessagePersonalDestinations(t *testing.T) {
	d := delivery{Email: "sam@example.test", Key: "k", Title: "t", Body: "b", URL: "u"}
	m := reminderMessage(d, envelope{Channel: "all", Via: "personal", IDs: []int64{7}})
	if m.Channel != "all" || m.IdempotencyKey != "k" || m.Recipient != "sam@example.test" || m.Via != "personal" ||
		m.Title != "t" || m.Body != "b" || m.URL != "u" || len(m.PersonalDestinationIDs) != 1 {
		t.Fatalf("message = %+v", m)
	}
	if m := reminderMessage(d, envelope{Via: "ntfy"}); m.PersonalDestinationIDs != nil {
		t.Fatalf("empty list set ids: %+v", m)
	}
}

func TestNextReminderOccurrence(t *testing.T) {
	now := time.Date(2026, 11, 20, 12, 0, 0, 0, time.UTC)
	zones := fakeZones{loc: time.UTC}
	t.Run("yearly gives the real day count", func(t *testing.T) {
		occ, days, ok, err := nextReminderOccurrence(samContext(true, 1995), 1, now, zones)
		if err != nil || !ok || occ != (Date{2026, 11, 21}) || days != 1 {
			t.Fatalf("got %v %d %v %v", occ, days, ok, err)
		}
	})
	t.Run("a past one-off has no occurrence", func(t *testing.T) {
		_, _, ok, err := nextReminderOccurrence(samContext(false, 2020), 1, now, zones)
		if err != nil || ok {
			t.Fatalf("ok=%v err=%v", ok, err)
		}
	})
	t.Run("a zone failure is returned", func(t *testing.T) {
		boom := errors.New("zone")
		_, _, ok, err := nextReminderOccurrence(samContext(true, 1995), 1, now, fakeZones{err: boom})
		if !errors.Is(err, boom) || ok {
			t.Fatalf("ok=%v err=%v", ok, err)
		}
	})
}
