package app

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/birthdays/internal/app/db"
)

const (
	maxOwnedBirthdays = 500
	maxSharesPerB     = 20
	maxGiftsPerAuthor = 50
	maxNoteLen        = 1000
	maxEmailLen       = 254
	maxCustomKinds    = 50
	maxKindNameLen    = 50
	maxBulkIDs        = 500

	// Fixed built-in kind ids (the migration inserts them explicitly); later steps build k<id> topics on these.
	kindBirthdayID    = 1
	kindAnniversaryID = 2
	kindOtherID       = 3
)

var emailPattern = regexp.MustCompile(`^[^@\s]+@[^@\s]+\.[^@\s]+$`)

// Enum values the settings columns accept (they mirror the table CHECKs).
var (
	startTabs     = []string{"auto", "add", "view"}
	listViews     = []string{"upcoming", "month", "name", "calendar"}
	calendarZooms = []string{"year", "month", "week"}
	colorSchemes  = []string{"confetti", "frosting", "candle"}
)

// settingsJSON is S from the HTTP API contract. The notify counters stay at their zero values until the notify routes
// land; ntfy comes from users.ntfy_user_id.
type settingsJSON struct {
	AutoRemind        bool    `json:"auto_remind"`
	DefaultOffsets    []int16 `json:"default_offsets"`
	StartTab          string  `json:"start_tab"`
	ListView          string  `json:"list_view"`
	CalendarZoom      string  `json:"calendar_zoom"`
	ColorScheme       string  `json:"color_scheme"`
	Ntfy              bool    `json:"ntfy"`
	Destinations      int64   `json:"destinations"`
	StaleDestinations int64   `json:"stale_destinations"`
	SendHour          int     `json:"send_hour"`
	TimeZone          string  `json:"time_zone"`
	DefaultNtfy       string  `json:"default_ntfy"`
}

type birthdayJSON struct {
	ID              int64   `json:"id"`
	Name            string  `json:"name"`
	Month           int16   `json:"month"`
	Day             int16   `json:"day"`
	Year            *int16  `json:"year"`
	Yearly          bool    `json:"yearly"`
	IsMine          bool    `json:"is_mine"`
	OwnerEmail      string  `json:"owner_email"`
	ReminderOffsets []int16 `json:"reminder_offsets"`
	// Kind is the viewer-effective kind (never null or absent). OwnerKindName is the owner's stored kind name for a
	// recipient and empty for the owner: the only owner-derived kind field a recipient sees.
	Kind          dateKindJSON `json:"kind"`
	OwnerKindName string       `json:"owner_kind_name"`
	// KindSource says where Kind came from: "owner" (the viewer owns the date), "refiled" (the viewer re-filed it) or
	// "default" (built-in identity, name-match or Other kinds).
	KindSource string `json:"kind_source"`
	// SendHour is the viewer's own send-hour override on this date (null = follows the default).
	SendHour *int16 `json:"send_hour"`
}

// sendHourPtr maps the nullable override column to the response pointer.
func sendHourPtr(v pgtype.Int2) *int16 {
	if !v.Valid {
		return nil
	}
	h := v.Int16
	return &h
}

// dateKindJSON is the kind object on a date response.
type dateKindJSON struct {
	ID      int64  `json:"id"`
	Name    string `json:"name"`
	BuiltIn bool   `json:"built_in"`
	Tint    int16  `json:"tint"`
	// GiftIdeas and Notes are the viewer's effective section toggles for this kind.
	GiftIdeas bool `json:"gift_ideas"`
	Notes     bool `json:"notes"`
}

// kindJSONFromRow builds the kind object from a GetKind row (the create and PUT handlers); the row already carries
// the caller's effective toggles.
func kindJSONFromRow(k db.GetKindRow) dateKindJSON {
	return dateKindJSON{ID: k.ID, Name: k.Name, BuiltIn: k.BuiltIn, Tint: k.Tint, GiftIdeas: k.GiftIdeas, Notes: k.Notes}
}

type giftJSON struct {
	ID          int64  `json:"id"`
	Text        string `json:"text"`
	Shared      bool   `json:"shared"`
	AuthorEmail string `json:"author_email"`
	Mine        bool   `json:"mine"`
}

// noteJSON is a date note: the viewer's own, or another author's shared one.
type noteJSON struct {
	Text        string `json:"text"`
	Shared      bool   `json:"shared"`
	AuthorEmail string `json:"author_email"`
	Mine        bool   `json:"mine"`
	UpdatedAt   string `json:"updated_at"`
}

func nonNil(s []int16) []int16 {
	if s == nil {
		return []int16{}
	}
	return s
}

func yearPtr(y pgtype.Int2) *int16 {
	if !y.Valid {
		return nil
	}
	v := y.Int16
	return &v
}

func int2(y *int) pgtype.Int2 {
	if y == nil {
		return pgtype.Int2{}
	}
	return pgtype.Int2{Int16: int16(*y), Valid: true}
}

// viewer is the signed-in person: the lowercase identity email plus their users row.
type viewer struct {
	email string
	user  db.User
}

// ensureUser upserts the caller's users row. The Access identity is trimmed and lowercased here, once; no handler or
// query normalizes it again. It writes the error response itself when it fails.
func (s *Server) ensureUser(w http.ResponseWriter, r *http.Request) (viewer, bool) {
	email, ok := s.email(w, r)
	if !ok {
		return viewer{}, false
	}
	u, err := s.Store.UpsertUser(r.Context(), email)
	if err != nil {
		s.internal(w, r, "upsert user", err)
		return viewer{}, false
	}
	return viewer{email: email, user: u}, true
}

func (s *Server) internal(w http.ResponseWriter, r *http.Request, what string, err error) {
	s.Logger.Error("request failed", "method", r.Method, "path", r.URL.Path, "step", what, "err", err)
	writeError(w, http.StatusInternalServerError, "internal")
}

// decodeBody reads the capped body into dst. It answers 413 itself when the cap was hit and returns ok=false; a body
// that is not the expected JSON yields ok=false with handled=false so the caller picks its own 400 code.
func decodeBody(w http.ResponseWriter, r *http.Request, dst any) (ok, handled bool) {
	body, tooLarge := readBody(r)
	if tooLarge {
		writeError(w, http.StatusRequestEntityTooLarge, "too_large")
		return false, true
	}
	if err := json.Unmarshal(body, dst); err != nil {
		return false, false
	}
	return true, false
}

func pathID(r *http.Request) (int64, bool) {
	id, err := strconv.ParseInt(chi.URLParam(r, "id"), 10, 64)
	if err != nil || id < 1 {
		return 0, false
	}
	return id, true
}

func (s *Server) settingsFor(ctx context.Context, u db.User) (settingsJSON, error) {
	counts, err := s.Store.GetDestinationCounts(ctx, u.ID)
	if err != nil {
		return settingsJSON{}, err
	}
	return settingsJSON{
		AutoRemind: u.AutoRemind, DefaultOffsets: nonNil(u.DefaultOffsets), StartTab: u.StartTab, ListView: u.ListView,
		CalendarZoom: u.CalendarZoom, ColorScheme: u.ColorScheme, Ntfy: u.NtfyUserID.Valid,
		Destinations: counts.Total, StaleDestinations: counts.Stale, SendHour: int(u.SendHour), TimeZone: u.TimeZone,
		DefaultNtfy: u.DefaultNtfy,
	}, nil
}

func (s *Server) handleMe(w http.ResponseWriter, r *http.Request) {
	v, ok := s.ensureUser(w, r)
	if !ok {
		return
	}
	set, err := s.settingsFor(r.Context(), v.user)
	if err != nil {
		s.internal(w, r, "settings", err)
		return
	}
	var notice any // JSON null when the column is NULL
	if v.user.CutoverNotice.Valid {
		notice = v.user.CutoverNotice.String
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"email": v.email, "settings": set, "cutover_notice": notice, "cutover_dropped": v.user.CutoverDropped,
	})
}

// handleDismissCutoverNotice clears the one-time share-cutover notice for the caller on every device. Idempotent.
func (s *Server) handleDismissCutoverNotice(w http.ResponseWriter, r *http.Request) {
	v, ok := s.ensureUser(w, r)
	if !ok {
		return
	}
	if err := s.Store.ClearCutoverNotice(r.Context(), v.user.ID); err != nil {
		s.internal(w, r, "clear cutover notice", err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// allowedOffset reports whether o is on the day (0), one day before (1) or a whole number of weeks, 1 to 52, before.
func allowedOffset(o int) bool {
	return o == 0 || o == 1 || (o >= 7 && o <= 364 && o%7 == 0)
}

// validOffsets checks every value is allowed, removes duplicates and returns the values farthest-first (descending).
// ok is false for any other value.
func validOffsets(in []int) (out []int16, ok bool) {
	out = []int16{}
	for _, o := range in {
		if !allowedOffset(o) {
			return nil, false
		}
		if !slices.Contains(out, int16(o)) {
			out = append(out, int16(o))
		}
	}
	slices.SortFunc(out, func(a, b int16) int { return int(b) - int(a) })
	return out, true
}

func (s *Server) handlePatchSettings(w http.ResponseWriter, r *http.Request) {
	v, ok := s.ensureUser(w, r)
	if !ok {
		return
	}
	var body struct {
		AutoRemind     *bool   `json:"auto_remind"`
		DefaultOffsets *[]int  `json:"default_offsets"`
		StartTab       *string `json:"start_tab"`
		ListView       *string `json:"list_view"`
		CalendarZoom   *string `json:"calendar_zoom"`
		ColorScheme    *string `json:"color_scheme"`
		SendHour       *int    `json:"send_hour"`
		TimeZone       *string `json:"time_zone"`
		DefaultNtfy    *string `json:"default_ntfy"`
	}
	raw, tooLarge := readBody(r)
	if tooLarge {
		writeError(w, http.StatusRequestEntityTooLarge, "too_large")
		return
	}
	// json.Unmarshal keeps going after a type error and returns the first one in document order; its Field picks the code.
	if err := json.Unmarshal(raw, &body); err != nil {
		code := "invalid_setting"
		var te *json.UnmarshalTypeError
		if errors.As(err, &te) {
			switch te.Field {
			case "send_hour":
				code = "invalid_hour"
			case "time_zone":
				code = "invalid_zone"
			}
		}
		writeError(w, http.StatusBadRequest, code)
		return
	}
	if body.AutoRemind == nil && body.DefaultOffsets == nil && body.StartTab == nil && body.ListView == nil &&
		body.CalendarZoom == nil && body.ColorScheme == nil && body.SendHour == nil && body.TimeZone == nil &&
		body.DefaultNtfy == nil {
		writeError(w, http.StatusBadRequest, "empty")
		return
	}
	var p db.UpdateSettingsParams
	p.UserID = v.user.ID
	if body.DefaultOffsets != nil {
		offs, ok := validOffsets(*body.DefaultOffsets)
		if !ok || len(offs) == 0 {
			writeError(w, http.StatusBadRequest, "invalid_offsets")
			return
		}
		p.DefaultOffsets = offs
	}
	enum := func(dst *pgtype.Text, val *string, allowed []string) bool {
		if val == nil {
			return true
		}
		if !slices.Contains(allowed, *val) {
			return false
		}
		*dst = pgtype.Text{String: *val, Valid: true}
		return true
	}
	if !enum(&p.StartTab, body.StartTab, startTabs) || !enum(&p.ListView, body.ListView, listViews) ||
		!enum(&p.CalendarZoom, body.CalendarZoom, calendarZooms) || !enum(&p.ColorScheme, body.ColorScheme, colorSchemes) {
		writeError(w, http.StatusBadRequest, "invalid_setting")
		return
	}
	if body.SendHour != nil {
		if *body.SendHour < 0 || *body.SendHour > 23 {
			writeError(w, http.StatusBadRequest, "invalid_hour")
			return
		}
		p.SendHour = int2(body.SendHour)
	}
	if body.TimeZone != nil {
		zone, ok := validZone(*body.TimeZone)
		if !ok {
			writeError(w, http.StatusBadRequest, "invalid_zone")
			return
		}
		p.TimeZone = pgtype.Text{String: zone, Valid: true}
	}
	if !enum(&p.DefaultNtfy, body.DefaultNtfy, []string{"main", "off"}) {
		writeError(w, http.StatusBadRequest, "invalid_setting")
		return
	}
	if body.AutoRemind != nil {
		p.AutoRemind = pgtype.Bool{Bool: *body.AutoRemind, Valid: true}
	}
	u, err := s.Store.UpdateSettings(r.Context(), p)
	if err != nil {
		s.internal(w, r, "update settings", err)
		return
	}
	set, err := s.settingsFor(r.Context(), u)
	if err != nil {
		s.internal(w, r, "settings", err)
		return
	}
	writeJSON(w, http.StatusOK, set)
}

// validName trims the name and checks 1-100 runes with no NUL.
func validName(name string) (string, bool) {
	name = strings.TrimSpace(name)
	n := utf8.RuneCountInString(name)
	if n < 1 || n > 100 || strings.ContainsRune(name, 0) {
		return "", false
	}
	return name, true
}

// checkDate validates month/day/year with ValidDate and returns the 400 code when it fails.
func checkDate(month, day int, year *int) (code string, ok bool) {
	if year != nil && (*year < 1900 || *year > 2200) {
		return "invalid_year", false
	}
	if month < 1 || month > 12 || day < 1 || day > 31 {
		return "invalid_date", false
	}
	var y *int16
	if year != nil {
		v := int16(*year)
		y = &v
	}
	if !ValidDate(int16(month), int16(day), y) {
		return "invalid_date", false
	}
	return "", true
}

type birthdayBody struct {
	Name   string `json:"name"`
	Month  int    `json:"month"`
	Day    int    `json:"day"`
	Year   *int   `json:"year"`
	Remind *bool  `json:"remind"`
	// Offsets is the raw value so parseBirthdayBody never fails on its type; only handleCreateBirthday reads it (a
	// present key, even null, is non-nil).
	Offsets json.RawMessage `json:"offsets"`
	// KindID is the raw value too (see Offsets); interpretKindID reads it after body validation.
	KindID json.RawMessage `json:"kind_id"`
	// Yearly is the raw value too; interpretYearly reads it after checkDate.
	Yearly json.RawMessage `json:"yearly"`
	// SendHour is create-only (interpretSendHour reads it in handleCreateBirthday); PUT ignores it, and later changes
	// go through PUT/DELETE /api/birthdays/{id}/send-hour.
	SendHour json.RawMessage `json:"send_hour"`
}

// interpretSendHour reads a create body's send_hour. An absent key or null means not given (nil, true); an integer
// 0..23 is that hour; anything else (out of range, fraction, string, bool) is not ok (400 invalid_hour).
func interpretSendHour(raw json.RawMessage) (*int16, bool) {
	if raw == nil || string(raw) == "null" {
		return nil, true
	}
	var h int
	if err := json.Unmarshal(raw, &h); err != nil || h < 0 || h > 23 {
		return nil, false
	}
	v := int16(h)
	return &v, true
}

// oneOffConstraint is the name of the DB CHECK that refuses a one-off date without a year (migration 00005).
const oneOffConstraint = "birthdays_one_off_needs_year"

// interpretYearly reads a body's yearly flag. An absent key or null means not given (nil, true); a JSON boolean is
// that value; anything else is not ok.
func interpretYearly(raw json.RawMessage) (*bool, bool) {
	if raw == nil || string(raw) == "null" {
		return nil, true
	}
	var v bool
	if err := json.Unmarshal(raw, &v); err != nil {
		return nil, false
	}
	return &v, true
}

// checkOneOff validates the yearly flag against the body's year and returns the sqlc parameter (unset when the body
// omits it). stored is the effective flag when the body omits it (true on create, the stored value on PUT). On failure
// it has written the 400.
func checkOneOff(w http.ResponseWriter, b birthdayBody, stored bool) (pgtype.Bool, bool) {
	y, ok := interpretYearly(b.Yearly)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid_date")
		return pgtype.Bool{}, false
	}
	effective := stored
	param := pgtype.Bool{}
	if y != nil {
		effective = *y
		param = pgtype.Bool{Bool: *y, Valid: true}
	}
	if !effective && b.Year == nil {
		writeError(w, http.StatusBadRequest, "invalid_year")
		return pgtype.Bool{}, false
	}
	return param, true
}

// isOneOffViolation reports whether err is the one-off-needs-a-year CHECK (SQLSTATE 23514).
func isOneOffViolation(err error) bool {
	var pe *pgconn.PgError
	return errors.As(err, &pe) && pe.Code == "23514" && pe.ConstraintName == oneOffConstraint
}

// interpretKindID reads a create / PUT body's kind_id. An absent key or null means no kind given (nil, true); an
// integer is that id; any other value (string, float, object, bool, overflow) is not ok (400 invalid_kind_target).
func interpretKindID(raw json.RawMessage) (*int64, bool) {
	if raw == nil || string(raw) == "null" {
		return nil, true
	}
	var id int64
	if err := json.Unmarshal(raw, &id); err != nil {
		return nil, false
	}
	return &id, true
}

// validKindTarget loads the kind a create / PUT wants to set: a built-in 1 or 2 or one of the caller's own customs.
// Other kinds (3), a foreign id and a missing id are not ok. Call it inside the transaction that holds LockUser.
func validKindTarget(ctx context.Context, q db.Querier, userID, id int64) (db.GetKindRow, bool, error) {
	if id == kindOtherID {
		return db.GetKindRow{}, false, nil
	}
	k, err := q.GetKind(ctx, db.GetKindParams{UserID: userID, KindID: id})
	if errors.Is(err, pgx.ErrNoRows) {
		return db.GetKindRow{}, false, nil
	}
	if err != nil {
		return db.GetKindRow{}, false, err
	}
	return k, true, nil
}

// createOffsets interprets a create body's offsets. present is false when the key is absent. ok is false for an
// ambiguous (remind also set) or invalid value.
func createOffsets(b birthdayBody) (offs []int16, present, ok bool) {
	if b.Offsets == nil {
		return nil, false, true
	}
	if b.Remind != nil || string(b.Offsets) == "null" {
		return nil, true, false
	}
	var in []int
	if err := json.Unmarshal(b.Offsets, &in); err != nil {
		return nil, true, false
	}
	offs, ok = validOffsets(in)
	return offs, true, ok
}

// parseBirthdayBody decodes and validates a create / replace body; on failure it has written the response.
func parseBirthdayBody(w http.ResponseWriter, r *http.Request) (birthdayBody, string, bool) {
	var b birthdayBody
	raw, tooLarge := readBody(r)
	if tooLarge {
		writeError(w, http.StatusRequestEntityTooLarge, "too_large")
		return b, "", false
	}
	if err := json.Unmarshal(raw, &b); err != nil {
		code := "invalid_name"
		var te *json.UnmarshalTypeError
		if errors.As(err, &te) {
			switch te.Field {
			case "month", "day":
				code = "invalid_date"
			case "year":
				code = "invalid_year"
			}
		}
		writeError(w, http.StatusBadRequest, code)
		return b, "", false
	}
	name, ok := validName(b.Name)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid_name")
		return b, "", false
	}
	if code, ok := checkDate(b.Month, b.Day, b.Year); !ok {
		writeError(w, http.StatusBadRequest, code)
		return b, "", false
	}
	return b, name, true
}

func (s *Server) handleListBirthdays(w http.ResponseWriter, r *http.Request) {
	v, ok := s.ensureUser(w, r)
	if !ok {
		return
	}
	rows, err := s.Store.ListViewerBirthdays(r.Context(), db.ListViewerBirthdaysParams{ViewerID: v.user.ID, ViewerEmail: v.email})
	if err != nil {
		s.internal(w, r, "list birthdays", err)
		return
	}
	out := make([]birthdayJSON, 0, len(rows))
	for _, b := range rows {
		out = append(out, birthdayJSON{ID: b.ID, Name: b.Name, Month: b.Month, Day: b.Day, Year: yearPtr(b.Year),
			IsMine: b.IsMine, OwnerEmail: b.OwnerEmail, ReminderOffsets: nonNil(b.ReminderOffsets), Yearly: b.Yearly,
			Kind: dateKindJSON{
				ID: b.KindID, Name: b.KindName, BuiltIn: b.KindBuiltIn, Tint: b.KindTint,
				GiftIdeas: b.KindGiftIdeas, Notes: b.KindNotes,
			},
			OwnerKindName: ownerKindName(b.IsMine, b.OwnerKindName), KindSource: b.KindSource,
			SendHour: sendHourPtr(b.SendHourOverride)})
	}
	writeJSON(w, http.StatusOK, map[string]any{"birthdays": out})
}

func (s *Server) handleCreateBirthday(w http.ResponseWriter, r *http.Request) {
	v, ok := s.ensureUser(w, r)
	if !ok {
		return
	}
	b, name, ok := parseBirthdayBody(w, r)
	if !ok {
		return
	}
	yearly, ok := checkOneOff(w, b, true)
	if !ok {
		return
	}
	custom, hasOffsets, ok := createOffsets(b)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid_offsets")
		return
	}
	kindID, ok := interpretKindID(b.KindID)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid_kind_target")
		return
	}
	sendHour, ok := interpretSendHour(b.SendHour)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid_hour")
		return
	}
	target := int64(kindBirthdayID)
	if kindID != nil {
		target = *kindID
	}
	remind := v.user.AutoRemind
	if b.Remind != nil {
		remind = *b.Remind
	}
	if hasOffsets {
		remind = len(custom) > 0
	}
	var out birthdayJSON
	var tooMany, badTarget bool
	err := s.Tx.InTx(r.Context(), func(q db.Querier) error {
		if _, err := q.LockUser(r.Context(), v.user.ID); err != nil { // serializes this person's cap check
			return err
		}
		n, err := q.CountOwnedBirthdays(r.Context(), v.user.ID)
		if err != nil {
			return err
		}
		if n >= maxOwnedBirthdays {
			tooMany = true
			return nil
		}
		kind, valid, err := validKindTarget(r.Context(), q, v.user.ID, target)
		if err != nil {
			return err
		}
		if !valid {
			badTarget = true
			return nil
		}
		row, err := q.InsertBirthday(r.Context(), db.InsertBirthdayParams{OwnerID: v.user.ID, Name: name,
			Month: int16(b.Month), Day: int16(b.Day), Year: int2(b.Year), KindID: pgtype.Int8{Int64: target, Valid: true},
			Yearly: yearly})
		if err != nil {
			return err
		}
		offsets := []int16{}
		if remind {
			offsets = slices.Clone(v.user.DefaultOffsets)
			if hasOffsets {
				offsets = custom
			}
			if _, err := q.UpsertViewerReminder(r.Context(), db.UpsertViewerReminderParams{
				ViewerID: v.user.ID, Offsets: offsets, BirthdayID: row.ID, ViewerEmail: v.email}); err != nil {
				return err
			}
			if hasOffsets { // the last selection becomes the default, in the same transaction
				if _, err := q.UpdateSettings(r.Context(), db.UpdateSettingsParams{
					UserID: v.user.ID, DefaultOffsets: offsets}); err != nil {
					return err
				}
			}
		}
		var storedHour *int16
		if sendHour != nil { // stored whether or not reminders are on: the row outlives reminders being off
			if _, err := q.UpsertViewerSendHour(r.Context(), db.UpsertViewerSendHourParams{UserID: v.user.ID,
				SendHour: *sendHour, BirthdayID: row.ID, ViewerEmail: v.email}); err != nil {
				return err
			}
			storedHour = sendHour
		}
		out = birthdayJSON{ID: row.ID, Name: row.Name, Month: row.Month, Day: row.Day, Year: yearPtr(row.Year),
			IsMine: true, OwnerEmail: v.email, ReminderOffsets: offsets, Yearly: row.Yearly,
			Kind: kindJSONFromRow(kind), KindSource: "owner", SendHour: storedHour}
		return nil
	})
	if isOneOffViolation(err) {
		writeError(w, http.StatusBadRequest, "invalid_year")
		return
	}
	if err != nil {
		s.internal(w, r, "create birthday", err)
		return
	}
	if tooMany {
		writeError(w, http.StatusConflict, "too_many_birthdays")
		return
	}
	if badTarget {
		writeError(w, http.StatusBadRequest, "invalid_kind_target")
		return
	}
	writeJSON(w, http.StatusCreated, out)
}

// viewerBirthday loads birthday id as the viewer. It answers 404 itself (no access and no such birthday look the same)
// and 500 on a database error, returning ok=false.
func (s *Server) viewerBirthday(w http.ResponseWriter, r *http.Request, v viewer, id int64) (birthdayJSON, bool) {
	row, err := s.Store.GetViewerBirthday(r.Context(), db.GetViewerBirthdayParams{
		ViewerID: v.user.ID, BirthdayID: id, ViewerEmail: v.email})
	if errors.Is(err, pgx.ErrNoRows) {
		writeError(w, http.StatusNotFound, "not_found")
		return birthdayJSON{}, false
	}
	if err != nil {
		s.internal(w, r, "get birthday", err)
		return birthdayJSON{}, false
	}
	return birthdayFromViewerRow(row), true
}

// birthdayFromViewerRow is the one construction of a date response from a GetViewerBirthday row.
func birthdayFromViewerRow(row db.GetViewerBirthdayRow) birthdayJSON {
	return birthdayJSON{ID: row.ID, Name: row.Name, Month: row.Month, Day: row.Day, Year: yearPtr(row.Year),
		IsMine: row.IsMine, OwnerEmail: row.OwnerEmail, ReminderOffsets: nonNil(row.ReminderOffsets),
		Yearly: row.Yearly,
		Kind: dateKindJSON{
			ID: row.KindID, Name: row.KindName, BuiltIn: row.KindBuiltIn, Tint: row.KindTint,
			GiftIdeas: row.KindGiftIdeas, Notes: row.KindNotes,
		},
		OwnerKindName: ownerKindName(row.IsMine, row.OwnerKindName), KindSource: row.KindSource,
		SendHour: sendHourPtr(row.SendHourOverride)}
}

// ownerKindName is the owner's stored kind name for a recipient, empty for the owner.
func ownerKindName(isMine bool, name string) string {
	if isMine {
		return ""
	}
	return name
}

// ownedBirthday is viewerBirthday plus the owner-only rule: a recipient gets 403 not_owner.
func (s *Server) ownedBirthday(w http.ResponseWriter, r *http.Request, v viewer, id int64) (birthdayJSON, bool) {
	b, ok := s.viewerBirthday(w, r, v, id)
	if !ok {
		return b, false
	}
	if !b.IsMine {
		writeError(w, http.StatusForbidden, "not_owner")
		return b, false
	}
	return b, true
}

func (s *Server) giftsFor(ctx context.Context, v viewer, birthdayID int64) ([]giftJSON, error) {
	rows, err := s.Store.ListViewerGifts(ctx, db.ListViewerGiftsParams{ViewerID: v.user.ID, BirthdayID: birthdayID, ViewerEmail: v.email})
	if err != nil {
		return nil, err
	}
	out := make([]giftJSON, 0, len(rows))
	for _, g := range rows {
		out = append(out, giftJSON{ID: g.ID, Text: g.Text, Shared: g.Shared, AuthorEmail: g.AuthorEmail, Mine: g.Mine})
	}
	return out, nil
}

func (s *Server) notesFor(ctx context.Context, v viewer, birthdayID int64) ([]noteJSON, error) {
	rows, err := s.Store.ListViewerNotes(ctx, db.ListViewerNotesParams{ViewerID: v.user.ID, BirthdayID: birthdayID, ViewerEmail: v.email})
	if err != nil {
		return nil, err
	}
	out := make([]noteJSON, 0, len(rows))
	for _, n := range rows {
		out = append(out, noteJSON{Text: n.Text, Shared: n.Shared, AuthorEmail: n.AuthorEmail, Mine: n.Mine, UpdatedAt: n.UpdatedAt.Time.UTC().Format(time.RFC3339)})
	}
	return out, nil
}

func (s *Server) handleGetBirthday(w http.ResponseWriter, r *http.Request) {
	v, ok := s.ensureUser(w, r)
	if !ok {
		return
	}
	id, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusNotFound, "not_found")
		return
	}
	b, ok := s.viewerBirthday(w, r, v, id)
	if !ok {
		return
	}
	resp := map[string]any{"birthday": b}
	if b.IsMine {
		shares, err := s.Store.ListOwnedShares(r.Context(), db.ListOwnedSharesParams{BirthdayID: id, OwnerID: v.user.ID})
		if err != nil {
			s.internal(w, r, "list shares", err)
			return
		}
		if shares == nil {
			shares = []string{}
		}
		resp["shares"] = shares
	}
	linkedWith := []linkedWithJSON{}
	if b.IsMine {
		var err error
		linkedWith, err = s.linkedWithFor(r.Context(), v, id)
		if err != nil {
			s.internal(w, r, "list linked with", err)
			return
		}
	}
	resp["linked_with"] = linkedWith
	// Hidden sections keep their data: Gift ideas off gives gifts: [] (the deployed web needs the array), Notes off
	// omits the notes key. The flags come from the viewer row, not a second query.
	gifts := []giftJSON{}
	if b.Kind.GiftIdeas {
		var err error
		gifts, err = s.giftsFor(r.Context(), v, id)
		if err != nil {
			s.internal(w, r, "list gifts", err)
			return
		}
		gifts, err = s.mergeLinkedGifts(r.Context(), v, id, gifts)
		if err != nil {
			s.internal(w, r, "list linked gifts", err)
			return
		}
	}
	resp["gifts"] = gifts
	if b.Kind.Notes {
		notes, err := s.notesFor(r.Context(), v, id)
		if err != nil {
			s.internal(w, r, "list notes", err)
			return
		}
		notes, err = s.mergeLinkedNotes(r.Context(), v, id, notes)
		if err != nil {
			s.internal(w, r, "list linked notes", err)
			return
		}
		resp["notes"] = notes
	}
	writeJSON(w, http.StatusOK, resp)
}

func (s *Server) handlePutBirthday(w http.ResponseWriter, r *http.Request) {
	v, ok := s.ensureUser(w, r)
	if !ok {
		return
	}
	id, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusNotFound, "not_found")
		return
	}
	cur, ok := s.ownedBirthday(w, r, v, id)
	if !ok {
		return
	}
	b, name, ok := parseBirthdayBody(w, r)
	if !ok {
		return
	}
	yearly, ok := checkOneOff(w, b, cur.Yearly)
	if !ok {
		return
	}
	kindID, ok := interpretKindID(b.KindID)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid_kind_target")
		return
	}
	p := db.UpdateOwnedBirthdayParams{Name: name, Month: int16(b.Month), Day: int16(b.Day), Year: int2(b.Year),
		Yearly: yearly, BirthdayID: id, OwnerID: v.user.ID}
	if kindID != nil {
		p.KindID = pgtype.Int8{Int64: *kindID, Valid: true}
	}
	var row db.UpdateOwnedBirthdayRow
	var newKind *dateKindJSON
	var badTarget, gone bool
	err := s.Tx.InTx(r.Context(), func(q db.Querier) error {
		if _, err := q.LockUser(r.Context(), v.user.ID); err != nil { // a kind delete cannot slip in between check and write
			return err
		}
		if kindID != nil {
			kind, valid, err := validKindTarget(r.Context(), q, v.user.ID, *kindID)
			if err != nil {
				return err
			}
			if !valid {
				badTarget = true
				return nil
			}
			nk := kindJSONFromRow(kind)
			newKind = &nk
		}
		var err error
		row, err = q.UpdateOwnedBirthday(r.Context(), p)
		if errors.Is(err, pgx.ErrNoRows) { // the date vanished since the read above
			gone = true
			return nil
		}
		return err
	})
	if isOneOffViolation(err) {
		writeError(w, http.StatusBadRequest, "invalid_year")
		return
	}
	if err != nil {
		s.internal(w, r, "update birthday", err)
		return
	}
	if badTarget {
		writeError(w, http.StatusBadRequest, "invalid_kind_target")
		return
	}
	if gone {
		writeError(w, http.StatusNotFound, "not_found")
		return
	}
	if newKind != nil {
		cur.Kind = *newKind
	}
	cur.Name, cur.Month, cur.Day, cur.Year, cur.Yearly = row.Name, row.Month, row.Day, yearPtr(row.Year), row.Yearly
	writeJSON(w, http.StatusOK, cur)
}

// deleteRecipientRouting drops the re-file and the date rule of the recipient with this email on one date, so a lost
// share leaves neither behind.
func deleteRecipientRouting(ctx context.Context, q db.Querier, birthdayID int64, email string) error {
	if err := q.DeleteRecipientKindOverride(ctx, db.DeleteRecipientKindOverrideParams{Email: email, BirthdayID: birthdayID}); err != nil {
		return err
	}
	if err := q.DeleteRecipientDateRoute(ctx, db.DeleteRecipientDateRouteParams{Email: email, BirthdayID: birthdayID}); err != nil {
		return err
	}
	return q.DeleteRecipientSendHour(ctx, db.DeleteRecipientSendHourParams{Email: email, BirthdayID: birthdayID})
}

func (s *Server) handleDeleteBirthday(w http.ResponseWriter, r *http.Request) {
	v, ok := s.ensureUser(w, r)
	if !ok {
		return
	}
	id, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusNotFound, "not_found")
		return
	}
	b, ok := s.viewerBirthday(w, r, v, id)
	if !ok {
		return
	}
	err := s.Tx.InTx(r.Context(), func(q db.Querier) error {
		ctx := r.Context()
		if b.IsMine {
			return s.deleteOwnedBirthday(ctx, q, v.user.ID, id)
		}
		// A recipient removes only their own share, reminders, gift ideas, re-file and date rule, in one transaction.
		// Lock order user -> date (the global order), so a concurrent recipient write cannot re-create an
		// override after the cleanup.
		if _, err := q.LockUser(ctx, v.user.ID); err != nil {
			return err
		}
		if _, err := q.LockBirthdayShared(ctx, id); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return nil // deleted meanwhile: nothing left to remove
			}
			return err
		}
		if _, err := q.DeleteOwnShare(ctx, db.DeleteOwnShareParams{BirthdayID: id, ViewerEmail: v.email}); err != nil {
			return err
		}
		if err := q.DeleteOwnReminders(ctx, db.DeleteOwnRemindersParams{BirthdayID: id, ViewerID: v.user.ID}); err != nil {
			return err
		}
		if err := q.DeleteOwnGifts(ctx, db.DeleteOwnGiftsParams{BirthdayID: id, ViewerID: v.user.ID}); err != nil {
			return err
		}
		if err := q.DeleteOwnNotes(ctx, db.DeleteOwnNotesParams{BirthdayID: id, ViewerID: v.user.ID}); err != nil {
			return err
		}
		return deleteRecipientRouting(ctx, q, id, v.email)
	})
	if err != nil {
		s.internal(w, r, "delete birthday", err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handlePutReminders(w http.ResponseWriter, r *http.Request) {
	v, ok := s.ensureUser(w, r)
	if !ok {
		return
	}
	id, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusNotFound, "not_found")
		return
	}
	if _, ok := s.viewerBirthday(w, r, v, id); !ok {
		return
	}
	var body struct {
		Offsets *[]int `json:"offsets"`
	}
	if ok, handled := decodeBody(w, r, &body); !ok || body.Offsets == nil {
		if !handled {
			writeError(w, http.StatusBadRequest, "invalid_offsets")
		}
		return
	}
	offs, ok := validOffsets(*body.Offsets)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid_offsets")
		return
	}
	if len(offs) == 0 {
		if _, err := s.Store.DeleteViewerReminder(r.Context(), db.DeleteViewerReminderParams{
			BirthdayID: id, ViewerID: v.user.ID, ViewerEmail: v.email}); err != nil {
			s.internal(w, r, "delete reminder", err)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"offsets": offs})
		return
	}
	n, err := s.Store.UpsertViewerReminder(r.Context(), db.UpsertViewerReminderParams{
		ViewerID: v.user.ID, Offsets: offs, BirthdayID: id, ViewerEmail: v.email})
	if err != nil {
		s.internal(w, r, "upsert reminder", err)
		return
	}
	if n == 0 {
		writeError(w, http.StatusNotFound, "not_found")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"offsets": offs})
}

// shareEmail trims, lowercases and validates an email from a share body.
func shareEmail(raw string) (string, bool) {
	e := strings.ToLower(strings.TrimSpace(raw))
	if len(e) > maxEmailLen || !emailPattern.MatchString(e) {
		return "", false
	}
	for _, c := range e {
		if c < 0x21 || c > 0x7e { // printable ASCII only: no NUL (Postgres rejects it) and no lower() mismatches
			return "", false
		}
	}
	return e, true
}

func (s *Server) handlePostShare(w http.ResponseWriter, r *http.Request) {
	v, ok := s.ensureUser(w, r)
	if !ok {
		return
	}
	id, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusNotFound, "not_found")
		return
	}
	if _, ok := s.ownedBirthday(w, r, v, id); !ok {
		return
	}
	var body struct {
		Email string `json:"email"`
	}
	if ok, handled := decodeBody(w, r, &body); !ok {
		if !handled {
			writeError(w, http.StatusBadRequest, "invalid_email")
		}
		return
	}
	email, ok := shareEmail(body.Email)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid_email")
		return
	}
	if email == v.email {
		writeError(w, http.StatusBadRequest, "self_share")
		return
	}
	status := http.StatusCreated
	tooMany, gone := false, false
	err := s.Tx.InTx(r.Context(), func(q db.Querier) error {
		if _, err := q.LockOwnedBirthday(r.Context(), db.LockOwnedBirthdayParams{BirthdayID: id, OwnerID: v.user.ID}); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				gone = true
				return nil
			}
			return err
		}
		existing, err := q.ListOwnedShares(r.Context(), db.ListOwnedSharesParams{BirthdayID: id, OwnerID: v.user.ID})
		if err != nil {
			return err
		}
		if slices.Contains(existing, email) {
			status = http.StatusOK
			return nil
		}
		if len(existing) >= maxSharesPerB {
			tooMany = true
			return nil
		}
		n, err := q.InsertOwnedShare(r.Context(), db.InsertOwnedShareParams{Email: email, BirthdayID: id, OwnerID: v.user.ID})
		if err == nil && n == 0 {
			gone = true
		}
		return err
	})
	if err != nil {
		s.internal(w, r, "share birthday", err)
		return
	}
	if gone {
		writeError(w, http.StatusNotFound, "not_found")
		return
	}
	if tooMany {
		writeError(w, http.StatusConflict, "too_many_shares")
		return
	}
	writeJSON(w, status, map[string]string{"email": email})
}

func (s *Server) handleDeleteShare(w http.ResponseWriter, r *http.Request) {
	v, ok := s.ensureUser(w, r)
	if !ok {
		return
	}
	id, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusNotFound, "not_found")
		return
	}
	if _, ok := s.ownedBirthday(w, r, v, id); !ok {
		return
	}
	var body struct {
		Email string `json:"email"`
	}
	if ok, handled := decodeBody(w, r, &body); !ok {
		if !handled {
			writeError(w, http.StatusBadRequest, "invalid_email")
		}
		return
	}
	email, ok := shareEmail(body.Email)
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid_email")
		return
	}
	err := s.Tx.InTx(r.Context(), func(q db.Querier) error {
		ctx := r.Context()
		if _, err := q.LockOwnedBirthday(ctx, db.LockOwnedBirthdayParams{BirthdayID: id, OwnerID: v.user.ID}); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return nil // deleted meanwhile: nothing left to unshare
			}
			return err
		}
		n, err := q.DeleteOwnedShare(ctx, db.DeleteOwnedShareParams{BirthdayID: id, OwnerID: v.user.ID, Email: email})
		if err != nil || n == 0 {
			return err // an absent share changes nothing (so the owner's own email, never a share, deletes nothing)
		}
		if err := q.DeleteSharedPersonReminders(ctx, db.DeleteSharedPersonRemindersParams{BirthdayID: id, OwnerID: v.user.ID, Email: email}); err != nil {
			return err
		}
		if err := q.DeleteSharedPersonGifts(ctx, db.DeleteSharedPersonGiftsParams{BirthdayID: id, OwnerID: v.user.ID, Email: email}); err != nil {
			return err
		}
		if err := q.DeleteSharedPersonNotes(ctx, db.DeleteSharedPersonNotesParams{BirthdayID: id, OwnerID: v.user.ID, Email: email}); err != nil {
			return err
		}
		return deleteRecipientRouting(ctx, q, id, email)
	})
	if err != nil {
		s.internal(w, r, "unshare birthday", err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// dateWriteTarget is the shared start of the per-date write handlers (gift create, note put and delete): the signed-in
// user, the path id, and the viewer-access check. It answers 404 itself when the id is bad or the date is not visible.
func (s *Server) dateWriteTarget(w http.ResponseWriter, r *http.Request) (viewer, int64, bool) {
	v, ok := s.ensureUser(w, r)
	if !ok {
		return viewer{}, 0, false
	}
	id, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusNotFound, "not_found")
		return viewer{}, 0, false
	}
	if _, ok := s.viewerBirthday(w, r, v, id); !ok {
		return viewer{}, 0, false
	}
	return v, id, true
}

// inDateLock runs fn in a transaction holding the lock pair for a per-date write, in the global order user -> date
// (user rows first, then date rows, on every path). The user lock serializes the viewer's own caps and upserts; the
// birthday lock waits for a concurrent unshare (gone is true when the date no longer exists). An error from fn rolls
// the transaction back.
func (s *Server) inDateLock(ctx context.Context, v viewer, id int64, fn func(q db.Querier) error) (gone bool, err error) {
	err = s.Tx.InTx(ctx, func(q db.Querier) error {
		if _, err := q.LockUser(ctx, v.user.ID); err != nil {
			return err
		}
		if _, err := q.LockBirthdayShared(ctx, id); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				gone = true
				return nil
			}
			return err
		}
		return fn(q)
	})
	return gone, err
}

func (s *Server) handlePostGift(w http.ResponseWriter, r *http.Request) {
	v, id, ok := s.dateWriteTarget(w, r)
	if !ok {
		return
	}
	var body struct {
		Text   string `json:"text"`
		Shared *bool  `json:"shared"`
	}
	if ok, handled := decodeBody(w, r, &body); !ok {
		if !handled {
			writeError(w, http.StatusBadRequest, "invalid_text")
		}
		return
	}
	text := strings.TrimSpace(body.Text)
	if n := utf8.RuneCountInString(text); n < 1 || n > 200 || strings.ContainsRune(text, 0) {
		writeError(w, http.StatusBadRequest, "invalid_text")
		return
	}
	shared := body.Shared != nil && *body.Shared
	var out giftJSON
	tooMany, lost := false, false
	gone, err := s.inDateLock(r.Context(), v, id, func(q db.Querier) error {
		n, err := q.CountViewerGifts(r.Context(), db.CountViewerGiftsParams{BirthdayID: id, ViewerID: v.user.ID})
		if err != nil {
			return err
		}
		if n >= maxGiftsPerAuthor {
			tooMany = true
			return nil
		}
		row, err := q.InsertViewerGift(r.Context(), db.InsertViewerGiftParams{ViewerID: v.user.ID, Text: text,
			Shared: shared, BirthdayID: id, ViewerEmail: v.email})
		if errors.Is(err, pgx.ErrNoRows) {
			lost = true
			return nil
		}
		if err != nil {
			return err
		}
		out = giftJSON{ID: row.ID, Text: row.Text, Shared: row.Shared, AuthorEmail: v.email, Mine: true}
		return nil
	})
	switch {
	case err != nil:
		s.internal(w, r, "create gift", err)
	case gone || lost:
		writeError(w, http.StatusNotFound, "not_found")
	case tooMany:
		writeError(w, http.StatusConflict, "too_many_gifts")
	default:
		writeJSON(w, http.StatusCreated, out)
	}
}

// handlePutNote creates or replaces the viewer's one note on a date they can see. The Notes toggle is never consulted:
// a hidden section still accepts writes.
func (s *Server) handlePutNote(w http.ResponseWriter, r *http.Request) {
	v, id, ok := s.dateWriteTarget(w, r)
	if !ok {
		return
	}
	raw, tooLarge := readBody(r)
	if tooLarge {
		writeError(w, http.StatusRequestEntityTooLarge, "too_large")
		return
	}
	var body struct {
		Text   *string `json:"text"`
		Shared *bool   `json:"shared"`
	}
	if err := json.Unmarshal(raw, &body); err != nil {
		code := "invalid_text"
		var te *json.UnmarshalTypeError
		if errors.As(err, &te) && te.Field == "shared" {
			code = "invalid_shared"
		}
		writeError(w, http.StatusBadRequest, code)
		return
	}
	if body.Text == nil {
		writeError(w, http.StatusBadRequest, "invalid_text")
		return
	}
	text := strings.TrimSpace(*body.Text)
	if n := utf8.RuneCountInString(text); n < 1 || n > maxNoteLen || strings.ContainsRune(text, 0) {
		writeError(w, http.StatusBadRequest, "invalid_text")
		return
	}
	shared := boolPtrToPg(body.Shared)
	var out noteJSON
	lost := false
	gone, err := s.inDateLock(r.Context(), v, id, func(q db.Querier) error {
		row, err := q.UpsertViewerNote(r.Context(), db.UpsertViewerNoteParams{ViewerID: v.user.ID, Text: text,
			Shared: shared, BirthdayID: id, ViewerEmail: v.email})
		if errors.Is(err, pgx.ErrNoRows) {
			lost = true // access lost (unshared) while this request waited
			return nil
		}
		if err != nil {
			return err
		}
		out = noteJSON{Text: row.Text, Shared: row.Shared, AuthorEmail: v.email, Mine: true, UpdatedAt: row.UpdatedAt.Time.UTC().Format(time.RFC3339)}
		return nil
	})
	switch {
	case err != nil:
		s.internal(w, r, "put note", err)
	case gone || lost:
		writeError(w, http.StatusNotFound, "not_found")
	default:
		writeJSON(w, http.StatusOK, out)
	}
}

// handleDeleteNote removes the viewer's own note; with no note it is a 204 no-op.
func (s *Server) handleDeleteNote(w http.ResponseWriter, r *http.Request) {
	v, id, ok := s.dateWriteTarget(w, r)
	if !ok {
		return
	}
	gone, err := s.inDateLock(r.Context(), v, id, func(q db.Querier) error {
		return q.DeleteOwnNote(r.Context(), db.DeleteOwnNoteParams{BirthdayID: id, ViewerID: v.user.ID})
	})
	switch {
	case err != nil:
		s.internal(w, r, "delete note", err)
	case gone:
		writeError(w, http.StatusNotFound, "not_found")
	default:
		w.WriteHeader(http.StatusNoContent)
	}
}

// handlePutBirthdaySendHour sets or replaces the viewer's own send-hour override on a date they can see.
func (s *Server) handlePutBirthdaySendHour(w http.ResponseWriter, r *http.Request) {
	v, id, ok := s.dateWriteTarget(w, r)
	if !ok {
		return
	}
	raw, tooLarge := readBody(r)
	if tooLarge {
		writeError(w, http.StatusRequestEntityTooLarge, "too_large")
		return
	}
	var body struct {
		SendHour *int `json:"send_hour"`
	}
	if err := json.Unmarshal(raw, &body); err != nil || body.SendHour == nil || *body.SendHour < 0 || *body.SendHour > 23 {
		writeError(w, http.StatusBadRequest, "invalid_hour")
		return
	}
	var hour int16
	lost := false
	gone, err := s.inDateLock(r.Context(), v, id, func(q db.Querier) error {
		h, err := q.UpsertViewerSendHour(r.Context(), db.UpsertViewerSendHourParams{UserID: v.user.ID,
			SendHour: int16(*body.SendHour), BirthdayID: id, ViewerEmail: v.email})
		if errors.Is(err, pgx.ErrNoRows) {
			lost = true
			return nil
		}
		hour = h
		return err
	})
	switch {
	case err != nil:
		s.internal(w, r, "put send hour", err)
	case gone || lost:
		writeError(w, http.StatusNotFound, "not_found")
	default:
		writeJSON(w, http.StatusOK, map[string]int16{"send_hour": hour})
	}
}

// handleDeleteBirthdaySendHour clears the viewer's own override; with none stored it is a 204 no-op.
func (s *Server) handleDeleteBirthdaySendHour(w http.ResponseWriter, r *http.Request) {
	v, id, ok := s.dateWriteTarget(w, r)
	if !ok {
		return
	}
	gone, err := s.inDateLock(r.Context(), v, id, func(q db.Querier) error {
		return q.DeleteViewerSendHour(r.Context(), db.DeleteViewerSendHourParams{UserID: v.user.ID, BirthdayID: id})
	})
	switch {
	case err != nil:
		s.internal(w, r, "delete send hour", err)
	case gone:
		writeError(w, http.StatusNotFound, "not_found")
	default:
		w.WriteHeader(http.StatusNoContent)
	}
}

// authorGift resolves a gift id for its author, then re-checks the author can still see the birthday it hangs off
// (GetViewerBirthday first, so every miss is the same 404). It answers 404 / 500 itself.
func (s *Server) authorGift(w http.ResponseWriter, r *http.Request, v viewer) (int64, bool) {
	id, ok := pathID(r)
	if !ok {
		writeError(w, http.StatusNotFound, "not_found")
		return 0, false
	}
	bid, err := s.Store.GetOwnGiftBirthday(r.Context(), db.GetOwnGiftBirthdayParams{GiftID: id, AuthorID: v.user.ID})
	if errors.Is(err, pgx.ErrNoRows) {
		writeError(w, http.StatusNotFound, "not_found")
		return 0, false
	}
	if err != nil {
		s.internal(w, r, "get gift", err)
		return 0, false
	}
	if _, ok := s.viewerBirthday(w, r, v, bid); !ok {
		return 0, false
	}
	return id, true
}

func (s *Server) handlePatchGift(w http.ResponseWriter, r *http.Request) {
	v, ok := s.ensureUser(w, r)
	if !ok {
		return
	}
	id, ok := s.authorGift(w, r, v)
	if !ok {
		return
	}
	var body struct {
		Shared *bool `json:"shared"`
	}
	if ok, handled := decodeBody(w, r, &body); !ok || body.Shared == nil {
		if !handled {
			writeError(w, http.StatusBadRequest, "invalid_shared")
		}
		return
	}
	row, err := s.Store.UpdateOwnGiftShared(r.Context(), db.UpdateOwnGiftSharedParams{Shared: *body.Shared, GiftID: id, AuthorID: v.user.ID})
	if errors.Is(err, pgx.ErrNoRows) {
		writeError(w, http.StatusNotFound, "not_found")
		return
	}
	if err != nil {
		s.internal(w, r, "update gift", err)
		return
	}
	writeJSON(w, http.StatusOK, giftJSON{ID: row.ID, Text: row.Text, Shared: row.Shared, AuthorEmail: v.email, Mine: true})
}

func (s *Server) handleDeleteGift(w http.ResponseWriter, r *http.Request) {
	v, ok := s.ensureUser(w, r)
	if !ok {
		return
	}
	id, ok := s.authorGift(w, r, v)
	if !ok {
		return
	}
	if _, err := s.Store.DeleteOwnGift(r.Context(), db.DeleteOwnGiftParams{GiftID: id, AuthorID: v.user.ID}); err != nil {
		s.internal(w, r, "delete gift", err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
