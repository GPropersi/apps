package app

import (
	"context"
	"errors"
	"net/http"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/done/internal/app/db"
)

// defaultSettings is the settings of someone with no user_settings row. Every value mirrors the column default in
// migrations/00002_user_settings.sql (an integration test proves they agree). UpdatedAt is left as the zero time:
// callers must not read it. TimeZoneConfirmed is false, like the column default.
func defaultSettings(email string) db.UserSetting {
	return db.UserSetting{
		Email:       email,
		TimeZone:    "America/Los_Angeles",
		DayEndsAt:   3,
		WeekStart:   "monday",
		TapMode:     "tap",
		Celebration: "goals",
		Haptics:     true,
		TileLook:    "tint",
		Scheme:      "confetti",
	}
}

// loadSettings returns the stored settings, or the defaults when the email has no row, and isDefault (see
// isDefaultZone). Any other error is returned.
func loadSettings(ctx context.Context, q db.Querier, email string) (row db.UserSetting, isDefault bool, err error) {
	row, err = q.GetUserSettings(ctx, email)
	if errors.Is(err, pgx.ErrNoRows) {
		return defaultSettings(email), isDefaultZone(db.UserSetting{}, false), nil
	}
	if err != nil {
		return db.UserSetting{}, false, err
	}
	return row, isDefaultZone(row, true), nil
}

// isDefaultZone is the one definition of is_default: the time zone has not been explicitly confirmed. It is true when
// the person has no user_settings row (found false) or the row's time_zone_confirmed is false. The settings handler and
// the home handler both call it; nothing recomputes it.
func isDefaultZone(row db.UserSetting, found bool) bool {
	return !found || !row.TimeZoneConfirmed
}

// settingsJSON is the settings answer. IsDefault is response-only.
type settingsJSON struct {
	TimeZone    string `json:"time_zone"`
	DayEndsAt   int    `json:"day_ends_at"`
	WeekStart   string `json:"week_start"`
	TapMode     string `json:"tap_mode"`
	Celebration string `json:"celebration"`
	Haptics     bool   `json:"haptics"`
	TileLook    string `json:"tile_look"`
	Scheme      string `json:"scheme"`
	IsDefault   bool   `json:"is_default"`
}

func settingsAnswer(row db.UserSetting, isDefault bool) settingsJSON {
	return settingsJSON{
		TimeZone: row.TimeZone, DayEndsAt: int(row.DayEndsAt), WeekStart: row.WeekStart, TapMode: row.TapMode,
		Celebration: row.Celebration, Haptics: row.Haptics, TileLook: row.TileLook, Scheme: row.Scheme,
		IsDefault: isDefault,
	}
}

// Allowed values of the enum settings; week_start goes through parseWeekStart.
var (
	tapModes       = []string{"tap", "hold"}
	celebrations   = []string{"always", "goals", "off"}
	tileLooks      = []string{"tint", "strong"}
	colourSchemes  = []string{"confetti", "frosting", "candle"}
	settingsFields = []string{"time_zone", "day_ends_at", "week_start", "tap_mode", "celebration", "haptics", "tile_look", "scheme"}
)

// enumSetting is one string setting checked by membership in an allowed list.
type enumSetting struct {
	key     string
	allowed []string
	dst     *pgtype.Text
}

// parseEnums checks each enum in order and returns the first failing key.
func parseEnums(o object, enums []enumSetting) (field string, ok bool) {
	for _, e := range enums {
		var v string
		switch o.value(e.key, false, &v) {
		case valueBad:
			return e.key, false
		case valueSet:
			if !slices.Contains(e.allowed, v) {
				return e.key, false
			}
			*e.dst = pgtype.Text{String: v, Valid: true}
		}
	}
	return "", true
}

// parseSettingsPatch validates a PATCH body in the published check order (time_zone, day_ends_at, week_start, tap_mode,
// celebration, haptics, tile_look, scheme) and returns the update parameters (an invalid nargs keeps the column). On
// failure it returns the first failing key.
func parseSettingsPatch(o object) (p db.UpdateUserSettingsParams, field string, ok bool) {
	var zone string
	switch o.value("time_zone", false, &zone) {
	case valueBad:
		return p, "time_zone", false
	case valueSet:
		zone = strings.TrimSpace(zone)
		if _, err := loadZone(zone); err != nil {
			return p, "time_zone", false
		}
		p.TimeZone = pgtype.Text{String: zone, Valid: true}
	}
	var day int
	switch o.value("day_ends_at", false, &day) {
	case valueBad:
		return p, "day_ends_at", false
	case valueSet:
		if !validDayEndsAt(day) {
			return p, "day_ends_at", false
		}
		p.DayEndsAt = pgtype.Int2{Int16: int16(day), Valid: true}
	}
	var week string
	switch o.value("week_start", false, &week) {
	case valueBad:
		return p, "week_start", false
	case valueSet:
		if _, err := parseWeekStart(week); err != nil {
			return p, "week_start", false
		}
		p.WeekStart = pgtype.Text{String: week, Valid: true}
	}
	if f, ok := parseEnums(o, []enumSetting{
		{"tap_mode", tapModes, &p.TapMode},
		{"celebration", celebrations, &p.Celebration},
	}); !ok {
		return p, f, false
	}
	var haptics bool
	switch o.value("haptics", false, &haptics) {
	case valueBad:
		return p, "haptics", false
	case valueSet:
		p.Haptics = pgtype.Bool{Bool: haptics, Valid: true}
	}
	if f, ok := parseEnums(o, []enumSetting{
		{"tile_look", tileLooks, &p.TileLook},
		{"scheme", colourSchemes, &p.Scheme},
	}); !ok {
		return p, f, false
	}
	return p, "", true
}

// patchUserSettings creates the person's row when missing (every column at its default) and applies the patch, in one
// transaction, and returns the stored row. The layer that owns the transaction owns this function; the PATCH handler is
// its only caller besides the integration test.
func patchUserSettings(ctx context.Context, tx Transactor, email string, patch db.UpdateUserSettingsParams) (db.UserSetting, error) {
	var row db.UserSetting
	err := tx.InTx(ctx, func(q db.Querier) error {
		if err := q.EnsureUserSettings(ctx, email); err != nil {
			return err
		}
		patch.Email = email
		var err error
		row, err = q.UpdateUserSettings(ctx, patch)
		return err
	})
	return row, err
}

func (s *Server) handleGetSettings(w http.ResponseWriter, r *http.Request) {
	email, ok := s.memberViewer(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthenticated")
		return
	}
	row, isDefault, err := loadSettings(r.Context(), s.Store, email)
	if err != nil {
		s.Logger.Error("load settings failed", "err_class", errClass(err))
		writeError(w, http.StatusInternalServerError, "internal")
		return
	}
	writeJSON(w, http.StatusOK, settingsAnswer(row, isDefault))
}

func (s *Server) handlePatchSettings(w http.ResponseWriter, r *http.Request) {
	email, ok := s.memberViewer(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthenticated")
		return
	}
	o, be := decodeObject(r, settingsFields...)
	if be != nil {
		be.write(w)
		return
	}
	if len(o) == 0 {
		writeInvalid(w, "")
		return
	}
	patch, field, ok := parseSettingsPatch(o)
	if !ok {
		writeInvalid(w, field)
		return
	}
	row, err := patchUserSettings(r.Context(), s.Tx, email, patch)
	if err != nil {
		s.Logger.Error("patch settings failed", "err_class", errClass(err))
		writeError(w, http.StatusInternalServerError, "internal")
		return
	}
	writeJSON(w, http.StatusOK, settingsAnswer(row, isDefaultZone(row, true)))
}
