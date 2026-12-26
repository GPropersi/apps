package app

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"slices"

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
}

// settingsPatch is the PATCH body. A pointer field is nil when the key is absent or null.
type settingsPatch struct {
	ColorScheme *string `json:"color_scheme"`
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
	return settingsJSON{ColorScheme: row.ColorScheme}, nil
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
	if patch.ColorScheme == nil {
		writeError(w, http.StatusBadRequest, "empty")
		return
	}
	if !slices.Contains(colorSchemes, *patch.ColorScheme) {
		writeError(w, http.StatusBadRequest, "invalid_setting")
		return
	}
	row, err := s.Store.UpsertPersonSettings(r.Context(), db.UpsertPersonSettingsParams{
		Email:       email,
		ColorScheme: pgtype.Text{String: *patch.ColorScheme, Valid: true},
	})
	if err != nil {
		s.Logger.Error("save settings failed", "class", errClass(err))
		writeError(w, http.StatusInternalServerError, "internal")
		return
	}
	writeJSON(w, http.StatusOK, settingsJSON{ColorScheme: row.ColorScheme})
}
