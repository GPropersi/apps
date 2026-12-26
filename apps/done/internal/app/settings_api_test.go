package app

import (
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gpropersi/apps/apps/done/internal/app/db"
)

func patchSettings(hn *harness, body string) *httptest.ResponseRecorder {
	hn.t.Helper()
	return hn.do(req{method: "PATCH", path: "/api/settings", json: true, body: body})
}

func getSettings(hn *harness, email string) *httptest.ResponseRecorder {
	hn.t.Helper()
	return hn.do(req{method: "GET", path: "/api/settings", header: map[string]string{"X-Test-Email": email}})
}

const defaultsBody = `{"time_zone":"America/Los_Angeles","day_ends_at":3,"week_start":"monday","tap_mode":"tap",` +
	`"celebration":"goals","haptics":true,"tile_look":"tint","scheme":"confetti","is_default":true}`

func wantBody(t *testing.T, name string, rec *httptest.ResponseRecorder, status int, body string) {
	t.Helper()
	if rec.Code != status || strings.TrimSpace(rec.Body.String()) != body {
		t.Errorf("%s = %d %q, want %d %s", name, rec.Code, rec.Body.String(), status, body)
	}
}

func TestSettingsGetDefaultsBeforeAnyRow(t *testing.T) {
	hn := newHarness(t)
	wantBody(t, "GET", getSettings(hn, testEmail), 200, defaultsBody)
	if len(hn.store.userSettings) != 0 {
		t.Fatal("GET created a user_settings row")
	}
}

func TestSettingsPatchRoundTripsEveryField(t *testing.T) {
	hn := newHarness(t)
	body := `{"time_zone":"Europe/Paris","day_ends_at":5,"week_start":"sunday","tap_mode":"hold","celebration":"off",` +
		`"haptics":false,"tile_look":"strong","scheme":"candle"}`
	want := `{"time_zone":"Europe/Paris","day_ends_at":5,"week_start":"sunday","tap_mode":"hold","celebration":"off",` +
		`"haptics":false,"tile_look":"strong","scheme":"candle","is_default":false}`
	wantBody(t, "PATCH", patchSettings(hn, body), 200, want)
	wantBody(t, "GET", getSettings(hn, testEmail), 200, want)
}

func TestSettingsPatchMissingFieldChangesNothing(t *testing.T) {
	hn := newHarness(t)
	patchSettings(hn, `{"tap_mode":"hold","day_ends_at":5}`)
	rec := patchSettings(hn, `{"scheme":"candle"}`)
	want := `{"time_zone":"America/Los_Angeles","day_ends_at":5,"week_start":"monday","tap_mode":"hold",` +
		`"celebration":"goals","haptics":true,"tile_look":"tint","scheme":"candle","is_default":true}`
	wantBody(t, "second PATCH", rec, 200, want)
}

func TestSettingsPatchInvalidBodies(t *testing.T) {
	long := strings.Repeat("a", 65)
	for name, c := range map[string]struct{ body, want string }{
		"empty object":         {`{}`, `{"error":"invalid"}`},
		"array":                {`[]`, `{"error":"invalid"}`},
		"null body":            {`null`, `{"error":"invalid"}`},
		"not json":             {`nope`, `{"error":"invalid"}`},
		"empty body":           {``, `{"error":"invalid"}`},
		"trailing data":        {`{"tap_mode":"tap"} {}`, `{"error":"invalid"}`},
		"unknown key":          {`{"is_default":false}`, `{"error":"invalid","field":"is_default"}`},
		"unknown beats value":  {`{"zebra":1,"tap_mode":"nope"}`, `{"error":"invalid","field":"zebra"}`},
		"smallest unknown key": {`{"zebra":1,"alpha":2}`, `{"error":"invalid","field":"alpha"}`},
		"unknown enum":         {`{"tap_mode":"nope"}`, `{"error":"invalid","field":"tap_mode"}`},
		"celebration enum":     {`{"celebration":"x"}`, `{"error":"invalid","field":"celebration"}`},
		"tile_look enum":       {`{"tile_look":"x"}`, `{"error":"invalid","field":"tile_look"}`},
		"scheme enum":          {`{"scheme":"x"}`, `{"error":"invalid","field":"scheme"}`},
		"week_start enum":      {`{"week_start":"friday"}`, `{"error":"invalid","field":"week_start"}`},
		"day_ends_at 7":        {`{"day_ends_at":7}`, `{"error":"invalid","field":"day_ends_at"}`},
		"day_ends_at -1":       {`{"day_ends_at":-1}`, `{"error":"invalid","field":"day_ends_at"}`},
		"day_ends_at float":    {`{"day_ends_at":1.5}`, `{"error":"invalid","field":"day_ends_at"}`},
		"day_ends_at string":   {`{"day_ends_at":"3"}`, `{"error":"invalid","field":"day_ends_at"}`},
		"unresolvable zone":    {`{"time_zone":"Nowhere/Land"}`, `{"error":"invalid","field":"time_zone"}`},
		"blank zone":           {`{"time_zone":"   "}`, `{"error":"invalid","field":"time_zone"}`},
		"65 byte zone":         {`{"time_zone":"` + long + `"}`, `{"error":"invalid","field":"time_zone"}`},
		"lone surrogate zone":  {`{"time_zone":"\ud800"}`, `{"error":"invalid","field":"time_zone"}`},
		"null value":           {`{"tap_mode":null}`, `{"error":"invalid","field":"tap_mode"}`},
		"haptics wrong type":   {`{"haptics":"yes"}`, `{"error":"invalid","field":"haptics"}`},
		"time_zone wrong type": {`{"time_zone":5}`, `{"error":"invalid","field":"time_zone"}`},
		"first in order wins":  {`{"scheme":"x","haptics":1,"tap_mode":"x"}`, `{"error":"invalid","field":"tap_mode"}`},
		"bad value before null": {`{"day_ends_at":9,"scheme":null}`,
			`{"error":"invalid","field":"day_ends_at"}`},
		"invalid utf8":   {"{\"time_zone\":\"\xff\"}", `{"error":"invalid"}`},
		"utf8 in a key":  {"{\"\xff\":1}", `{"error":"invalid"}`},
		"valid then bad": {`{"tap_mode":"hold","scheme":"x"}`, `{"error":"invalid","field":"scheme"}`},
	} {
		hn := newHarness(t)
		wantBody(t, name, patchSettings(hn, c.body), 400, c.want)
		if len(hn.store.userSettings) != 0 {
			t.Errorf("%s: a rejected PATCH created or changed a user_settings row", name)
		}
	}
}

func TestSettingsInvalidPatchLeavesExistingRowUnchanged(t *testing.T) {
	hn := newHarness(t)
	patchSettings(hn, `{"tap_mode":"hold"}`)
	before := hn.store.userSettings[testEmail]
	patchSettings(hn, `{"scheme":"candle","tap_mode":"nope"}`)
	if hn.store.userSettings[testEmail] != before {
		t.Fatal("an invalid PATCH changed the stored row")
	}
}

func TestSettingsPatchTrimsTimeZone(t *testing.T) {
	hn := newHarness(t)
	rec := patchSettings(hn, `{"time_zone":"  Europe/Paris  "}`)
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), `"time_zone":"Europe/Paris"`) {
		t.Fatalf("PATCH = %d %s", rec.Code, rec.Body.String())
	}
	if got := hn.store.userSettings[testEmail].TimeZone; got != "Europe/Paris" {
		t.Fatalf("stored zone = %q, want trimmed", got)
	}
}

func TestSettingsPatchChunkedBodyOver4KiBIs413(t *testing.T) {
	hn := newHarness(t)
	body := `{"time_zone":"` + strings.Repeat("a", 5000) + `"}`
	rec := hn.do(req{method: "PATCH", path: "/api/settings", json: true, chunk: true, body: body})
	wantBody(t, "chunked", rec, 413, `{"error":"too_large"}`)
	rec = patchSettings(hn, body)
	wantBody(t, "content-length", rec, 413, `{"error":"too_large"}`)
	if len(hn.store.userSettings) != 0 {
		t.Fatal("a too-large PATCH created a row")
	}
}

func TestSettingsPatchIsBehindStateChanging(t *testing.T) {
	hn := newHarness(t)
	rec := hn.do(req{method: "PATCH", path: "/api/settings", body: `{"tap_mode":"hold"}`})
	wantBody(t, "no content type", rec, 415, `{"error":"unsupported_media_type"}`)
	rec = hn.do(req{method: "PATCH", path: "/api/settings", json: true, body: `{"tap_mode":"hold"}`,
		header: map[string]string{"Origin": "https://evil.example"}})
	wantBody(t, "foreign origin", rec, 403, `{"error":"cross_site"}`)
	if len(hn.store.userSettings) != 0 {
		t.Fatal("a guarded PATCH reached the handler")
	}
}

func TestSettingsUpdateFailureRollsBackTheFirstRow(t *testing.T) {
	hn := newHarness(t)
	hn.store.failUpdateUserSettings = errBoom
	rec := patchSettings(hn, `{"tap_mode":"hold"}`)
	wantBody(t, "PATCH", rec, 500, `{"error":"internal"}`)
	if len(hn.store.userSettings) != 0 {
		t.Fatal("a failed update left a user_settings row behind")
	}
}

func TestSettingsGetFailureIs500(t *testing.T) {
	hn := newHarness(t)
	hn.store.failGetUserSettings = errBoom
	wantBody(t, "GET", getSettings(hn, testEmail), 500, `{"error":"internal"}`)
}

func TestSettingsArePerPerson(t *testing.T) {
	hn := newHarness(t)
	patchSettings(hn, `{"tap_mode":"hold","time_zone":"Europe/Paris"}`)
	wantBody(t, "other person", getSettings(hn, "other@example.test"), 200, defaultsBody)
}

func TestSettingsIsDefaultFollowsTimeZoneConfirmation(t *testing.T) {
	hn := newHarness(t)
	isDefault := func(rec *httptest.ResponseRecorder, want string) {
		t.Helper()
		if rec.Code != 200 || !strings.Contains(rec.Body.String(), `"is_default":`+want) {
			t.Fatalf("response %d %s, want is_default %s", rec.Code, rec.Body.String(), want)
		}
	}
	isDefault(getSettings(hn, testEmail), "true")
	isDefault(patchSettings(hn, `{"tap_mode":"hold"}`), "true")
	isDefault(getSettings(hn, testEmail), "true")
	isDefault(patchSettings(hn, `{"time_zone":"America/Los_Angeles"}`), "false") // equal to the current zone still counts
	isDefault(getSettings(hn, testEmail), "false")
	isDefault(patchSettings(hn, `{"scheme":"candle"}`), "false")
	isDefault(getSettings(hn, "other@example.test"), "true")
}

func TestIsDefaultZone(t *testing.T) {
	for name, c := range map[string]struct {
		confirmed, found, want bool
	}{
		"not found":            {false, false, true},
		"not found, confirmed": {true, false, true},
		"found unconfirmed":    {false, true, true},
		"found confirmed":      {true, true, false},
	} {
		if got := isDefaultZone(db.UserSetting{TimeZoneConfirmed: c.confirmed}, c.found); got != c.want {
			t.Errorf("%s: isDefaultZone = %v, want %v", name, got, c.want)
		}
	}
}
