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
	if rec.Code != 200 || strings.TrimSpace(rec.Body.String()) != `{"color_scheme":"candle"}` {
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

func TestSettingsPatchRefusals(t *testing.T) {
	for name, c := range map[string]struct {
		body   string
		status int
		code   string
	}{
		"empty object":     {`{}`, 400, "empty"},
		"null value":       {`{"color_scheme":null}`, 400, "empty"},
		"unknown key":      {`{"x":1}`, 400, "empty"},
		"unknown scheme":   {`{"color_scheme":"neon"}`, 400, "invalid_setting"},
		"wrong type":       {`{"color_scheme":7}`, 400, "invalid_setting"},
		"array":            {`[]`, 400, "invalid_body"},
		"string":           {`"candle"`, 400, "invalid_body"},
		"null body":        {`null`, 400, "invalid_body"},
		"empty body":       {``, 400, "invalid_body"},
		"truncated":        {`{"color_scheme":`, 400, "invalid_body"},
		"trailing data":    {`{"color_scheme":"candle"} x`, 400, "invalid_body"},
		"oversized chunks": {`{"color_scheme":"` + strings.Repeat("a", 5000) + `"}`, 413, "too_large"},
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
