package app

import (
	"strings"
	"testing"

	"github.com/gpropersi/apps/apps/birthdays/migrations"
)

// One-off dates: the yearly flag on create, PUT and every read, and the one-off-needs-a-year rule.

const oneOffHead = `"name":"Sam","month":11,"day":21`

func (hn *harness) wantStored(id int64, yearly bool) {
	hn.t.Helper()
	b, ok := hn.store.birthdayByID(id)
	if !ok {
		hn.t.Fatalf("no birthday %d", id)
	}
	if b.OneOff == yearly {
		hn.t.Errorf("stored yearly = %v, want %v", !b.OneOff, yearly)
	}
}

func TestOneOffCreateDefaultsToYearly(t *testing.T) {
	hn := newHarness(t)
	for _, body := range []string{sam, `{` + oneOffHead + `,"yearly":null}`, `{` + oneOffHead + `,"yearly":true}`} {
		b := hn.create(alice, body)
		if !b.Yearly {
			t.Errorf("%s: yearly false, want true", body)
		}
		hn.wantStored(b.ID, true)
	}
}

func TestOneOffCreateWithYearAgreesEverywhere(t *testing.T) {
	hn := newHarness(t)
	b := hn.create(alice, `{`+oneOffHead+`,"year":2030,"yearly":false}`)
	if b.Yearly {
		t.Error("create response yearly true, want false")
	}
	if hn.dateFor(alice, b.ID).Yearly {
		t.Error("detail yearly true, want false")
	}
	list := hn.listDates(alice)
	if len(list) != 1 || list[0].Yearly {
		t.Errorf("list %+v, want one one-off", list)
	}
}

func TestOneOffCreateWithoutYearIsRejected(t *testing.T) {
	hn := newHarness(t)
	for _, body := range []string{`{` + oneOffHead + `,"yearly":false}`, `{` + oneOffHead + `,"year":null,"yearly":false}`} {
		hn.wantStatus(hn.as(alice, "POST", "/api/birthdays", body), 400, "invalid_year")
	}
	if n := len(hn.store.birthdays); n != 0 {
		t.Errorf("%d dates stored by rejected creates, want 0", n)
	}
}

func TestOneOffPutOmittingFlagKeepsIt(t *testing.T) {
	hn := newHarness(t)
	b := hn.create(alice, `{`+oneOffHead+`,"year":2030,"yearly":false}`)
	rec := hn.putDate(alice, b.ID, `{`+oneOffHead+`,"year":2031}`)
	hn.wantStatus(rec, 200, "")
	var got bday
	decode(t, rec.Body.String(), &got)
	if got.Yearly {
		t.Error("PUT response yearly true, want false")
	}
	if hn.dateFor(alice, b.ID).Yearly {
		t.Error("detail yearly true after PUT, want false")
	}
	hn.wantStored(b.ID, false)
}

func TestOneOffPutToOneOffWithoutYearIsRejected(t *testing.T) {
	hn := newHarness(t)
	b := hn.create(alice, `{`+oneOffHead+`,"year":1990}`)
	hn.wantStatus(hn.putDate(alice, b.ID, `{`+oneOffHead+`,"yearly":false}`), 400, "invalid_year")
	hn.wantStored(b.ID, true)
	if d := hn.dateFor(alice, b.ID); d.Year == nil || *d.Year != 1990 {
		t.Errorf("row changed: %+v", d)
	}
}

func TestOneOffPutClearingYearOfStoredOneOffIsRejected(t *testing.T) {
	hn := newHarness(t)
	b := hn.create(alice, `{`+oneOffHead+`,"year":2030,"yearly":false}`)
	hn.wantStatus(hn.putDate(alice, b.ID, `{`+oneOffHead+`}`), 400, "invalid_year")
	hn.wantStatus(hn.putDate(alice, b.ID, `{`+oneOffHead+`,"year":null}`), 400, "invalid_year")
	hn.wantStored(b.ID, false)
	if d := hn.dateFor(alice, b.ID); d.Year == nil || *d.Year != 2030 {
		t.Errorf("row changed: %+v", d)
	}
}

func TestOneOffPutBackToYearlyWithoutYear(t *testing.T) {
	hn := newHarness(t)
	b := hn.create(alice, `{`+oneOffHead+`,"year":2030,"yearly":false}`)
	rec := hn.putDate(alice, b.ID, `{`+oneOffHead+`,"yearly":true}`)
	hn.wantStatus(rec, 200, "")
	var got bday
	decode(t, rec.Body.String(), &got)
	if !got.Yearly || got.Year != nil {
		t.Errorf("PUT response %+v, want yearly without a year", got)
	}
	if d := hn.dateFor(alice, b.ID); !d.Yearly || d.Year != nil {
		t.Errorf("detail %+v, want yearly without a year", d)
	}
}

func TestOneOffNonBooleanYearlyIsInvalidDate(t *testing.T) {
	hn := newHarness(t)
	b := hn.create(alice, sam)
	for _, raw := range []string{`"no"`, `1`, `0`, `{}`, `[]`} {
		body := `{` + oneOffHead + `,"year":1990,"yearly":` + raw + `}`
		hn.wantStatus(hn.as(alice, "POST", "/api/birthdays", body), 400, "invalid_date")
		hn.wantStatus(hn.putDate(alice, b.ID, body), 400, "invalid_date")
	}
	if n := len(hn.store.birthdays); n != 1 {
		t.Errorf("%d dates stored, want 1", n)
	}
}

func TestOneOffErrorOrdering(t *testing.T) {
	hn := newHarness(t)
	b := hn.create(alice, sam)
	missing := `{` + oneOffHead + `,"yearly":false`
	// 404 and 403 beat invalid_year.
	hn.wantStatus(hn.putDate(alice, 9999, missing+`}`), 404, "not_found")
	hn.share(alice, b.ID, bob)
	hn.wantStatus(hn.putDate(bob, b.ID, missing+`}`), 403, "not_owner")
	// invalid_year beats invalid_kind_target and invalid_offsets.
	hn.wantStatus(hn.as(alice, "POST", "/api/birthdays", missing+`,"kind_id":"x"}`), 400, "invalid_year")
	hn.wantStatus(hn.putDate(alice, b.ID, missing+`,"kind_id":"x"}`), 400, "invalid_year")
	hn.wantStatus(hn.as(alice, "POST", "/api/birthdays", missing+`,"offsets":"x"}`), 400, "invalid_year")
	// A year-range error stays invalid_year, and checkDate errors beat a non-boolean yearly.
	hn.wantStatus(hn.as(alice, "POST", "/api/birthdays", `{`+oneOffHead+`,"year":1800,"yearly":false}`), 400, "invalid_year")
	hn.wantStatus(hn.as(alice, "POST", "/api/birthdays", `{"name":"Sam","month":11,"day":21,"year":1800,"yearly":"no"}`), 400, "invalid_year")
}

func TestOneOffDatabaseBackstopIs400(t *testing.T) {
	hn := newHarness(t)
	b := hn.create(alice, sam)
	hn.store.forceOneOffViolation = true
	hn.wantStatus(hn.as(alice, "POST", "/api/birthdays", sam), 400, "invalid_year")
	hn.wantStatus(hn.putDate(alice, b.ID, sam), 400, "invalid_year")
	hn.store.forceOneOffViolation = false
	if n := len(hn.store.birthdays); n != 1 {
		t.Errorf("%d dates stored, want 1", n)
	}
	hn.wantStored(b.ID, true)
	if d := hn.dateFor(alice, b.ID); d.Year == nil || *d.Year != 1990 {
		t.Errorf("row changed: %+v", d)
	}
}

// The Go constant and the migration are the only link to the real constraint name: a drifted constant would turn a
// concurrent-PUT violation into a 500.
func TestOneOffConstraintNameMatchesMigration(t *testing.T) {
	if oneOffConstraint != "birthdays_one_off_needs_year" {
		t.Fatalf("constant %q", oneOffConstraint)
	}
	raw, err := migrations.FS.ReadFile("00005_one_off_dates.sql")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(raw), oneOffConstraint) {
		t.Errorf("migration lacks %q", oneOffConstraint)
	}
}
