package app

import (
	"io/fs"
	"reflect"
	"regexp"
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
	if rec.Code != 200 || got.Settings.ColorScheme != "confetti" {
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
	if rec.Code != 200 || strings.TrimSpace(rec.Body.String()) != `{"color_scheme":"candle","display_name":""}` {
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
	if got := patch(`{"display_name":"  Ann Lee \t"}`); got != `{"color_scheme":"confetti","display_name":"Ann Lee"}` {
		t.Fatalf("set = %s", got)
	}
	if got := hn.nameOf(testEmail); got != "Ann Lee" {
		t.Fatalf("me name = %q", got)
	}
	// A colour-only patch keeps the name; a name-only patch keeps the colour.
	if got := patch(`{"color_scheme":"candle"}`); got != `{"color_scheme":"candle","display_name":"Ann Lee"}` {
		t.Fatalf("colour only = %s", got)
	}
	if got := patch(`{"display_name":"Ann"}`); got != `{"color_scheme":"candle","display_name":"Ann"}` {
		t.Fatalf("name only = %s", got)
	}
	// Both together; exactly 40 runes is allowed.
	forty := strings.Repeat("é", 40)
	if got := patch(`{"color_scheme":"frosting","display_name":"` + forty + `"}`); got != `{"color_scheme":"frosting","display_name":"`+forty+`"}` {
		t.Fatalf("both = %s", got)
	}
	// Accented and CJK names are fine.
	if got := patch(`{"display_name":"Zoë 李"}`); got != `{"color_scheme":"frosting","display_name":"Zoë 李"}` {
		t.Fatalf("unicode = %s", got)
	}
	// An empty string clears it.
	if got := patch(`{"display_name":""}`); got != `{"color_scheme":"frosting","display_name":""}` {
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
