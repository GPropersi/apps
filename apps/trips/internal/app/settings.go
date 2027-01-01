package app

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/trips/internal/app/db"
)

// colorSchemes must match the values in person_settings_color_scheme_check (migration 00003); a test compares them.
var colorSchemes = []string{"confetti", "frosting", "candle"}

const defaultColorScheme = "confetti"

// The send-time defaults and range match migration 00008 (person_settings_send_hour_check and the column defaults); a
// test compares them. Hour 0 is midnight, so a fallback must set the hour explicitly, never leave the zero value.
const (
	defaultSendHour = 7
	defaultTimeZone = "America/Los_Angeles"
	maxSendHour     = 23
)

// settingsJSON is one person's settings as the web sees them: the PATCH answer and the "settings" part of /api/me.
type settingsJSON struct {
	ColorScheme string `json:"color_scheme"`
	DisplayName string `json:"display_name"`
	SendHour    int    `json:"send_hour"`
	TimeZone    string `json:"time_zone"`
}

// defaultSettings is what a person with no row (or an unreadable row) sees.
func defaultSettings() settingsJSON {
	return settingsJSON{ColorScheme: defaultColorScheme, SendHour: defaultSendHour, TimeZone: defaultTimeZone}
}

func settingsFromRow(row db.PersonSetting) settingsJSON {
	return settingsJSON{ColorScheme: row.ColorScheme, DisplayName: row.DisplayName, SendHour: int(row.SendHour), TimeZone: row.TimeZone}
}

// maxDisplayNameRunes matches the varchar(40) of person_settings.display_name (migration 00005).
const maxDisplayNameRunes = 40

// settingsPatch is the PATCH body. A pointer field is nil when the key is absent or null.
type settingsPatch struct {
	ColorScheme *string `json:"color_scheme"`
	DisplayName *string `json:"display_name"`
	SendHour    *int    `json:"send_hour"`
	TimeZone    *string `json:"time_zone"`
}

// settingsFor reads one person's settings. A person with no row gets the defaults, and nothing is written.
func (s *Server) settingsFor(ctx context.Context, email string) (settingsJSON, error) {
	row, err := s.Store.GetPersonSettings(ctx, email)
	if errors.Is(err, pgx.ErrNoRows) {
		return defaultSettings(), nil
	}
	if err != nil {
		return settingsJSON{}, err
	}
	return settingsFromRow(row), nil
}

// settingsErrorCode names the 400 code for a body that does not decode into settingsPatch.
func settingsErrorCode(err error) string {
	var ute *json.UnmarshalTypeError
	if !errors.As(err, &ute) {
		return "invalid_body"
	}
	switch ute.Field {
	case "send_hour":
		return "invalid_hour"
	case "time_zone":
		return "invalid_zone"
	}
	return "invalid_setting"
}

// patchParams checks every field of a patch and builds the upsert params; a non-empty code means the patch is refused
// and nothing may be written.
func patchParams(email string, patch settingsPatch) (db.UpsertPersonSettingsParams, string) {
	params := db.UpsertPersonSettingsParams{Email: email}
	if patch.ColorScheme != nil {
		if !slices.Contains(colorSchemes, *patch.ColorScheme) {
			return params, "invalid_setting"
		}
		params.ColorScheme = pgtype.Text{String: *patch.ColorScheme, Valid: true}
	}
	if patch.DisplayName != nil {
		name, ok := cleanDisplayName(*patch.DisplayName)
		if !ok {
			return params, "invalid_display_name"
		}
		params.DisplayName = pgtype.Text{String: name, Valid: true}
	}
	if patch.SendHour != nil {
		if *patch.SendHour < 0 || *patch.SendHour > maxSendHour {
			return params, "invalid_hour"
		}
		params.SendHour = pgtype.Int2{Int16: int16(*patch.SendHour), Valid: true}
	}
	if patch.TimeZone != nil {
		zone, ok := validZone(*patch.TimeZone)
		if !ok {
			return params, "invalid_zone"
		}
		params.TimeZone = pgtype.Text{String: zone, Valid: true}
	}
	return params, ""
}

func (s *Server) handleSettingsPatch(w http.ResponseWriter, r *http.Request) {
	email, ok := s.email(w, r)
	if !ok {
		return
	}
	body, tooLarge := readBody(r)
	if tooLarge {
		writeError(w, http.StatusRequestEntityTooLarge, "too_large")
		return
	}
	trimmed := bytes.TrimSpace(body)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		writeError(w, http.StatusBadRequest, "invalid_body")
		return
	}
	var patch settingsPatch
	if err := json.Unmarshal(trimmed, &patch); err != nil {
		writeError(w, http.StatusBadRequest, settingsErrorCode(err))
		return
	}
	if patch.ColorScheme == nil && patch.DisplayName == nil && patch.SendHour == nil && patch.TimeZone == nil {
		writeError(w, http.StatusBadRequest, "empty")
		return
	}
	params, code := patchParams(email, patch)
	if code != "" {
		writeError(w, http.StatusBadRequest, code)
		return
	}
	row, err := s.Store.UpsertPersonSettings(r.Context(), params)
	if err != nil {
		s.Logger.Error("save settings failed", "class", errClass(err))
		writeError(w, http.StatusInternalServerError, "internal")
		return
	}
	writeJSON(w, http.StatusOK, settingsFromRow(row))
}

// cleanDisplayName trims a name and reports whether it is allowed: at most maxDisplayNameRunes runes, no control (Cc),
// format (Cf), line or paragraph separator (Zl, Zp) character and no U+FFFD, and at least one visible (non-space) rune
// when non-empty. The empty string is allowed (it clears the name).
func cleanDisplayName(raw string) (string, bool) {
	name := strings.TrimSpace(raw)
	if utf8.RuneCountInString(name) > maxDisplayNameRunes {
		return "", false
	}
	visible := false
	for _, r := range name {
		if unicode.IsControl(r) || unicode.Is(unicode.Cf, r) || unicode.Is(unicode.Zl, r) || unicode.Is(unicode.Zp, r) || r == utf8.RuneError {
			return "", false
		}
		if !unicode.IsSpace(r) {
			visible = true
		}
	}
	if name != "" && !visible {
		return "", false
	}
	return name, true
}
