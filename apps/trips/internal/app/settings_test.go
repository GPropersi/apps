package app

import (
	"io/fs"
	"reflect"
	"regexp"
	"strconv"
	"strings"
	"testing"

	"github.com/gpropersi/apps/apps/trips/migrations"
)

const otherEmail = "other@example.test"

type meSettings struct {
	Settings settingsJSON `json:"settings"`
}

func (hn *harness) schemeOf(email string) string {
	hn.t.Helper()
	rec := hn.as(email, req{method: "GET", path: "/api/me"})
	if rec.Code != 200 {
		hn.t.Fatalf("me = %d %s", rec.Code, rec.Body.String())
	}
	var got meSettings
	decode(hn.t, rec.Body.String(), &got)
	return got.Settings.ColorScheme
}

func TestMeDefaultsSettingsAndWritesNoRow(t *testing.T) {
	hn := newHarness(t)
	if got := hn.schemeOf(testEmail); got != "confetti" {
		t.Fatalf("color_scheme = %q, want confetti", got)
	}
	if n := len(hn.store.personSettings); n != 0 {
		t.Fatalf("GET /api/me wrote %d settings rows", n)
	}
}

func TestMeSettingsReadFailureFailsOpen(t *testing.T) {
	hn := newHarnessLogged(t, nil)
	hn.store.failGetSettings = errBoom
	rec := hn.do(req{method: "GET", path: "/api/me"})
	var got meSettings
	decode(t, rec.Body.String(), &got)
	if rec.Code != 200 || got.Settings.ColorScheme != "confetti" || got.Settings.SendHour != 7 || got.Settings.TimeZone != "America/Los_Angeles" {
		t.Fatalf("me = %d %s", rec.Code, rec.Body.String())
	}
	logs := hn.logs.String()
	if !strings.Contains(logs, "settings read failed") || !strings.Contains(logs, "class=") {
		t.Fatalf("log lacks the failure and its class: %s", logs)
	}
	if strings.Contains(logs, testEmail) {
		t.Fatalf("log carries the email: %s", logs)
	}
}

func TestMeSettingsReadFailureKeepsPhoneSection(t *testing.T) {
	hn := newHarnessWith(t, notifsOn)
	hn.store.failGetSettings = errBoom
	rec := hn.do(req{method: "GET", path: "/api/me"})
	var got meBody
	decode(t, rec.Body.String(), &got)
	if rec.Code != 200 || !got.Notifs || got.Phone == nil {
		t.Fatalf("me = %d %s", rec.Code, rec.Body.String())
	}
}

func TestSettingsPatchSavesAndIsPerPerson(t *testing.T) {
	hn := newHarness(t)
	rec := hn.do(req{method: "PATCH", path: "/api/settings", json: true, body: `{"color_scheme":"candle"}`})
	if rec.Code != 200 || strings.TrimSpace(rec.Body.String()) != `{"color_scheme":"candle","display_name":"","send_hour":7,"time_zone":"America/Los_Angeles"}` {
		t.Fatalf("patch = %d %s", rec.Code, rec.Body.String())
	}
	if got := hn.schemeOf(testEmail); got != "candle" {
		t.Fatalf("me after patch = %q", got)
	}
	// Overwrite: a second PATCH replaces the stored value.
	rec = hn.do(req{method: "PATCH", path: "/api/settings", json: true, body: `{"color_scheme":"frosting"}`})
	if rec.Code != 200 || rec.Header().Get("Cache-Control") != "no-store" || hn.schemeOf(testEmail) != "frosting" {
		t.Fatalf("overwrite = %d %s", rec.Code, rec.Body.String())
	}
	if got := hn.schemeOf(otherEmail); got != "confetti" {
		t.Fatalf("another person's scheme = %q, want confetti", got)
	}
}

func (hn *harness) nameOf(email string) string {
	hn.t.Helper()
	rec := hn.as(email, req{method: "GET", path: "/api/me"})
	var got meSettings
	decode(hn.t, rec.Body.String(), &got)
	return got.Settings.DisplayName
}

func TestSettingsPatchDisplayName(t *testing.T) {
	hn := newHarness(t)
	patch := func(body string) string {
		rec := hn.do(req{method: "PATCH", path: "/api/settings", json: true, body: body})
		if rec.Code != 200 {
			t.Fatalf("patch %s = %d %s", body, rec.Code, rec.Body.String())
		}
		return strings.TrimSpace(rec.Body.String())
	}
	// Trimmed, and read back from /api/me.
	const tail = `,"send_hour":7,"time_zone":"America/Los_Angeles"}`
	if got := patch(`{"display_name":"  Ann Lee \t"}`); got != `{"color_scheme":"confetti","display_name":"Ann Lee"`+tail {
		t.Fatalf("set = %s", got)
	}
	if got := hn.nameOf(testEmail); got != "Ann Lee" {
		t.Fatalf("me name = %q", got)
	}
	// A colour-only patch keeps the name; a name-only patch keeps the colour.
	if got := patch(`{"color_scheme":"candle"}`); got != `{"color_scheme":"candle","display_name":"Ann Lee"`+tail {
		t.Fatalf("colour only = %s", got)
	}
	if got := patch(`{"display_name":"Ann"}`); got != `{"color_scheme":"candle","display_name":"Ann"`+tail {
		t.Fatalf("name only = %s", got)
	}
	// Both together; exactly 40 runes is allowed.
	forty := strings.Repeat("é", 40)
	if got := patch(`{"color_scheme":"frosting","display_name":"` + forty + `"}`); got != `{"color_scheme":"frosting","display_name":"`+forty+`"`+tail {
		t.Fatalf("both = %s", got)
	}
	// Accented and CJK names are fine.
	if got := patch(`{"display_name":"Zoë 李"}`); got != `{"color_scheme":"frosting","display_name":"Zoë 李"`+tail {
		t.Fatalf("unicode = %s", got)
	}
	// An empty string clears it.
	if got := patch(`{"display_name":""}`); got != `{"color_scheme":"frosting","display_name":""`+tail {
		t.Fatalf("clear = %s", got)
	}
	if got := hn.nameOf(testEmail); got != "" {
		t.Fatalf("me name after clear = %q", got)
	}
}

func TestSettingsPatchRefusals(t *testing.T) {
	for name, c := range map[string]struct {
		body   string
		status int
		code   string
	}{
		"empty object":          {`{}`, 400, "empty"},
		"null value":            {`{"color_scheme":null}`, 400, "empty"},
		"both null":             {`{"color_scheme":null,"display_name":null}`, 400, "empty"},
		"name 41 runes":         {`{"display_name":"` + strings.Repeat("é", 41) + `"}`, 400, "invalid_display_name"},
		"name newline":          {`{"display_name":"a\nb"}`, 400, "invalid_display_name"},
		"name tab":              {`{"display_name":"a\tb"}`, 400, "invalid_display_name"},
		"name NUL":              {`{"display_name":"a\u0000b"}`, 400, "invalid_display_name"},
		"name line separator":   {`{"display_name":"a\u2028b"}`, 400, "invalid_display_name"},
		"name zero-width only":  {`{"display_name":"\u200b"}`, 400, "invalid_display_name"},
		"name RTL override":     {`{"display_name":"a\u202eb"}`, 400, "invalid_display_name"},
		"name replacement char": {`{"display_name":"a\ufffdb"}`, 400, "invalid_display_name"},
		"name wrong type":       {`{"display_name":7}`, 400, "invalid_setting"},
		"bad name, good colour": {`{"color_scheme":"candle","display_name":"` + strings.Repeat("a", 41) + `"}`, 400, "invalid_display_name"},
		"good name, bad colour": {`{"color_scheme":"neon","display_name":"Ann"}`, 400, "invalid_setting"},
		"hour 24":               {`{"send_hour":24}`, 400, "invalid_hour"},
		"hour -1":               {`{"send_hour":-1}`, 400, "invalid_hour"},
		"hour string":           {`{"send_hour":"7"}`, 400, "invalid_hour"},
		"hour fraction":         {`{"send_hour":7.5}`, 400, "invalid_hour"},
		"hour bool":             {`{"send_hour":true}`, 400, "invalid_hour"},
		"zone empty":            {`{"time_zone":""}`, 400, "invalid_zone"},
		"zone Local":            {`{"time_zone":"Local"}`, 400, "invalid_zone"},
		"zone unknown":          {`{"time_zone":"Mars/Phobos"}`, 400, "invalid_zone"},
		"zone number":           {`{"time_zone":5}`, 400, "invalid_zone"},
		"zone lower-cased":      {`{"time_zone":"europe/lisbon"}`, 400, "invalid_zone"},
		"zone too long":         {`{"time_zone":"` + strings.Repeat("a", 65) + `"}`, 400, "invalid_zone"},
		"good hour, bad zone":   {`{"send_hour":9,"time_zone":"Mars/Phobos"}`, 400, "invalid_zone"},
		"bad hour, good zone":   {`{"send_hour":25,"time_zone":"Europe/Lisbon"}`, 400, "invalid_hour"},
		"hour and zone null":    {`{"send_hour":null,"time_zone":null}`, 400, "empty"},
		"unknown key":           {`{"x":1}`, 400, "empty"},
		"unknown scheme":        {`{"color_scheme":"neon"}`, 400, "invalid_setting"},
		"wrong type":            {`{"color_scheme":7}`, 400, "invalid_setting"},
		"array":                 {`[]`, 400, "invalid_body"},
		"string":                {`"candle"`, 400, "invalid_body"},
		"null body":             {`null`, 400, "invalid_body"},
		"empty body":            {``, 400, "invalid_body"},
		"truncated":             {`{"color_scheme":`, 400, "invalid_body"},
		"trailing data":         {`{"color_scheme":"candle"} x`, 400, "invalid_body"},
		"oversized chunks":      {`{"color_scheme":"` + strings.Repeat("a", 5000) + `"}`, 413, "too_large"},
	} {
		t.Run(name, func(t *testing.T) {
			hn := newHarness(t)
			rec := hn.do(req{method: "PATCH", path: "/api/settings", json: true, body: c.body, chunk: c.status == 413})
			wantError(t, rec.Code, rec.Body.String(), c.code, rec)
			if rec.Code != c.status {
				t.Fatalf("status = %d, want %d", rec.Code, c.status)
			}
			if n := len(hn.store.personSettings); n != 0 {
				t.Fatalf("%d settings rows written", n)
			}
		})
	}
}

func (hn *harness) settingsOf(email string) settingsJSON {
	hn.t.Helper()
	rec := hn.as(email, req{method: "GET", path: "/api/me"})
	var got meSettings
	decode(hn.t, rec.Body.String(), &got)
	return got.Settings
}

func TestSettingsPatchSendHourAndZone(t *testing.T) {
	hn := newHarness(t)
	patch := func(body string) settingsJSON {
		rec := hn.do(req{method: "PATCH", path: "/api/settings", json: true, body: body})
		if rec.Code != 200 {
			t.Fatalf("patch %s = %d %s", body, rec.Code, rec.Body.String())
		}
		var got settingsJSON
		decode(t, rec.Body.String(), &got)
		return got
	}
	// Hour 0 is midnight and a valid stored value, not "unset".
	if got := patch(`{"send_hour":0}`); got.SendHour != 0 || got.TimeZone != "America/Los_Angeles" {
		t.Fatalf("hour 0 = %+v", got)
	}
	if got := patch(`{"send_hour":21}`); got.SendHour != 21 || got.TimeZone != "America/Los_Angeles" || got.ColorScheme != "confetti" || got.DisplayName != "" {
		t.Fatalf("hour only = %+v", got)
	}
	if got := patch(`{"time_zone":" Europe/Lisbon "}`); got.TimeZone != "Europe/Lisbon" || got.SendHour != 21 {
		t.Fatalf("zone only = %+v", got)
	}
	// A colour or name patch keeps both; an hour-only or zone-only patch keeps the other.
	if got := patch(`{"color_scheme":"candle","display_name":"Ann"}`); got.SendHour != 21 || got.TimeZone != "Europe/Lisbon" {
		t.Fatalf("colour and name = %+v", got)
	}
	if got := patch(`{"send_hour":23}`); got.TimeZone != "Europe/Lisbon" || got.ColorScheme != "candle" || got.DisplayName != "Ann" {
		t.Fatalf("hour keeps the rest = %+v", got)
	}
	if got := patch(`{"send_hour":9,"time_zone":"Asia/Tokyo"}`); got.SendHour != 9 || got.TimeZone != "Asia/Tokyo" {
		t.Fatalf("both = %+v", got)
	}
	if got := hn.settingsOf(testEmail); got.SendHour != 9 || got.TimeZone != "Asia/Tokyo" {
		t.Fatalf("me = %+v", got)
	}
	// Each person's values are their own.
	if got := hn.settingsOf(otherEmail); got.SendHour != 7 || got.TimeZone != "America/Los_Angeles" {
		t.Fatalf("other person = %+v", got)
	}
}

func TestSettingsPatchRefusedWritesNothingOverStoredValues(t *testing.T) {
	hn := newHarness(t)
	rec := hn.do(req{method: "PATCH", path: "/api/settings", json: true, body: `{"send_hour":5,"time_zone":"Europe/Lisbon"}`})
	if rec.Code != 200 {
		t.Fatalf("seed = %d", rec.Code)
	}
	rec = hn.do(req{method: "PATCH", path: "/api/settings", json: true, body: `{"color_scheme":"candle","send_hour":99}`})
	wantError(t, rec.Code, rec.Body.String(), "invalid_hour", rec)
	if got := hn.settingsOf(testEmail); got.ColorScheme != "confetti" || got.SendHour != 5 || got.TimeZone != "Europe/Lisbon" {
		t.Fatalf("refused patch changed %+v", got)
	}
}

func TestSendTimeDefaultsMatchTheMigration(t *testing.T) {
	sql, err := fs.ReadFile(migrations.FS, "00008_reminder_settings.sql")
	if err != nil {
		t.Fatal(err)
	}
	text := string(sql)
	for _, want := range []string{
		"send_hour smallint NOT NULL DEFAULT " + strconv.Itoa(defaultSendHour),
		"CHECK (send_hour BETWEEN 0 AND " + strconv.Itoa(maxSendHour) + ")",
		"time_zone text NOT NULL DEFAULT '" + defaultTimeZone + "'",
		"CHECK (char_length(time_zone) BETWEEN 1 AND " + strconv.Itoa(maxZoneNameLen) + ")",
	} {
		if !strings.Contains(text, want) {
			t.Fatalf("migration 00008 lacks %q", want)
		}
	}
}

func TestSettingsPatchStoreFailureIs500(t *testing.T) {
	hn := newHarnessLogged(t, nil)
	hn.store.failTripStore = errBoom
	rec := hn.do(req{method: "PATCH", path: "/api/settings", json: true, body: `{"color_scheme":"candle"}`})
	wantError(t, rec.Code, rec.Body.String(), "internal", rec)
	logs := hn.logs.String()
	if rec.Code != 500 || strings.Contains(logs, testEmail) ||
		!strings.Contains(logs, "save settings failed") || !strings.Contains(logs, "class=") {
		t.Fatalf("status = %d, logs = %s", rec.Code, logs)
	}
}

func TestColorSchemesMatchTheMigrationCheck(t *testing.T) {
	sql, err := fs.ReadFile(migrations.FS, "00003_trips.sql")
	if err != nil {
		t.Fatal(err)
	}
	m := regexp.MustCompile(`person_settings_color_scheme_check CHECK \(color_scheme IN \(([^)]*)\)\)`).FindSubmatch(sql)
	if m == nil {
		t.Fatal("the colour scheme CHECK is not in the migration")
	}
	var got []string
	for _, v := range strings.Split(string(m[1]), ",") {
		got = append(got, strings.Trim(strings.TrimSpace(v), "'"))
	}
	if !reflect.DeepEqual(got, colorSchemes) {
		t.Fatalf("migration CHECK %v != colorSchemes %v", got, colorSchemes)
	}
	if defaultColorScheme != colorSchemes[0] {
		t.Fatal("default scheme is not the first listed")
	}
}
