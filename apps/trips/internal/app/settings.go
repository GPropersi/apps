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

// settingsJSON is one person's settings as the web sees them: the PATCH answer and the "settings" part of /api/me.
type settingsJSON struct {
	ColorScheme string `json:"color_scheme"`
	DisplayName string `json:"display_name"`
}

// maxDisplayNameRunes matches the varchar(40) of person_settings.display_name (migration 00005).
const maxDisplayNameRunes = 40

// settingsPatch is the PATCH body. A pointer field is nil when the key is absent or null.
type settingsPatch struct {
	ColorScheme *string `json:"color_scheme"`
	DisplayName *string `json:"display_name"`
}

// settingsFor reads one person's settings. A person with no row gets the defaults, and nothing is written.
func (s *Server) settingsFor(ctx context.Context, email string) (settingsJSON, error) {
	row, err := s.Store.GetPersonSettings(ctx, email)
	if errors.Is(err, pgx.ErrNoRows) {
		return settingsJSON{ColorScheme: defaultColorScheme}, nil
	}
	if err != nil {
		return settingsJSON{}, err
	}
	return settingsJSON{ColorScheme: row.ColorScheme, DisplayName: row.DisplayName}, nil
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
		var ute *json.UnmarshalTypeError
		if errors.As(err, &ute) {
			writeError(w, http.StatusBadRequest, "invalid_setting")
		} else {
			writeError(w, http.StatusBadRequest, "invalid_body")
		}
		return
	}
	if patch.ColorScheme == nil && patch.DisplayName == nil {
		writeError(w, http.StatusBadRequest, "empty")
		return
	}
	params := db.UpsertPersonSettingsParams{Email: email}
	if patch.ColorScheme != nil {
		if !slices.Contains(colorSchemes, *patch.ColorScheme) {
			writeError(w, http.StatusBadRequest, "invalid_setting")
			return
		}
		params.ColorScheme = pgtype.Text{String: *patch.ColorScheme, Valid: true}
	}
	if patch.DisplayName != nil {
		name, ok := cleanDisplayName(*patch.DisplayName)
		if !ok {
			writeError(w, http.StatusBadRequest, "invalid_display_name")
			return
		}
		params.DisplayName = pgtype.Text{String: name, Valid: true}
	}
	row, err := s.Store.UpsertPersonSettings(r.Context(), params)
	if err != nil {
		s.Logger.Error("save settings failed", "class", errClass(err))
		writeError(w, http.StatusInternalServerError, "internal")
		return
	}
	writeJSON(w, http.StatusOK, settingsJSON{ColorScheme: row.ColorScheme, DisplayName: row.DisplayName})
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
