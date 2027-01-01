package app

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/trips/internal/app/db"
)

// typeIcons is the allow-list of icons a custom type may carry. It equals the custom_types_icon_check list in
// migration 00004 (a test reads the migration and compares).
var typeIcons = []string{"travel", "stay", "food", "activity", "rest", "explore", "star", "heart", "camera", "music",
	"bag", "sun", "mountain", "car", "boat", "bike", "gift", "flag"}

// itemTypes is every value an item's type may hold: the six built-in types and custom. It equals the items_type_check
// list in migration 00004 (a test reads the migration and compares).
var itemTypes = []string{"travel", "stay", "food", "activity", "rest", "explore", "custom"}

func pgInt8(v int64) pgtype.Int8 { return pgtype.Int8{Int64: v, Valid: true} }

// ---- JSON shapes -----------------------------------------------------------------------------------------------------------

// typeOut is the one rendering of a custom type.
type typeOut struct {
	ID        int64  `json:"id"`
	Name      string `json:"name"`
	Icon      string `json:"icon"`
	Tint      int16  `json:"tint"`
	Version   int64  `json:"version"`
	UpdatedAt string `json:"updated_at"`
}

func typeJSON(t db.CustomType) typeOut {
	return typeOut{ID: t.ID, Name: t.Name, Icon: t.Icon, Tint: t.Tint, Version: t.Version,
		UpdatedAt: t.UpdatedAt.Time.UTC().Format(time.RFC3339)}
}

// itemRef names an item in a refusal body: the items a type is still used by, or the items a trip date change would strand.
type itemRef struct {
	ID        int64
	Title     string
	StartDate pgtype.Date
	EndDate   pgtype.Date
}

// itemRefOut is the contract's itemRef JSON; end_date is null when the item has none.
type itemRefOut struct {
	ID        int64   `json:"id"`
	Title     string  `json:"title"`
	StartDate string  `json:"start_date"`
	EndDate   *string `json:"end_date"`
}

func itemRefJSON(r itemRef) itemRefOut {
	out := itemRefOut{ID: r.ID, Title: r.Title, StartDate: r.StartDate.Time.Format(dateLayout)}
	if r.EndDate.Valid {
		end := r.EndDate.Time.Format(dateLayout)
		out.EndDate = &end
	}
	return out
}

// itemOut is the one rendering of an item; optional fields are null when absent, booking fields are "" when empty.
type itemOut struct {
	ID                 int64   `json:"id"`
	Type               string  `json:"type"`
	CustomTypeID       *int64  `json:"custom_type_id"`
	Title              string  `json:"title"`
	StartDate          string  `json:"start_date"`
	StartTime          *string `json:"start_time"`
	Slot               *string `json:"slot"`
	TimeZone           string  `json:"time_zone"`
	EndDate            *string `json:"end_date"`
	EndTime            *string `json:"end_time"`
	EndTimeZone        *string `json:"end_time_zone"`
	ConfirmationNumber string  `json:"confirmation_number"`
	Address            string  `json:"address"`
	Link               string  `json:"link"`
	Cost               string  `json:"cost"`
	Notes              string  `json:"notes"`
	Version            int64   `json:"version"`
	UpdatedAt          string  `json:"updated_at"`
}

func clockString(t pgtype.Time) *string {
	if !t.Valid {
		return nil
	}
	h, m := clockParts(t)
	s := fmt.Sprintf("%02d:%02d", h, m)
	return &s
}

func dateString(d pgtype.Date) *string {
	if !d.Valid {
		return nil
	}
	s := d.Time.Format(dateLayout)
	return &s
}

func textString(t pgtype.Text) *string {
	if !t.Valid {
		return nil
	}
	s := t.String
	return &s
}

func itemJSON(it db.Item) itemOut {
	var custom *int64
	if it.CustomTypeID.Valid {
		id := it.CustomTypeID.Int64
		custom = &id
	}
	return itemOut{ID: it.ID, Type: it.Type, CustomTypeID: custom, Title: it.Title, StartDate: it.StartDate.Time.Format(dateLayout),
		StartTime: clockString(it.StartTime), Slot: textString(it.Slot), TimeZone: it.TimeZone, EndDate: dateString(it.EndDate),
		EndTime: clockString(it.EndTime), EndTimeZone: textString(it.EndTimeZone), ConfirmationNumber: it.ConfirmationNumber,
		Address: it.Address, Link: it.Link, Cost: it.Cost, Notes: it.Notes, Version: it.Version,
		UpdatedAt: it.UpdatedAt.Time.UTC().Format(time.RFC3339)}
}

// ---- request plumbing ------------------------------------------------------------------------------------------------------

// parseRecordID parses a record path value ({typeID} and {itemID}). Only the canonical decimal form of a positive id is
// accepted; anything else answers 410 item_gone, exactly like a record that does not exist. It runs in the handler before
// the service's authorize, so the answer is the same for a viewer and for a missing trip and leaks nothing.
func parseRecordID(w http.ResponseWriter, r *http.Request, param string) (int64, bool) {
	rawID := chi.URLParam(r, param)
	id, err := strconv.ParseInt(rawID, 10, 64)
	if err != nil || id < 1 || strconv.FormatInt(id, 10) != rawID {
		writeError(w, http.StatusGone, "item_gone")
		return 0, false
	}
	return id, true
}

// decodeObject reads the capped body into dst and requires a JSON object; it checks no field. An oversized body is 413
// too_large; an empty body, null, an array, a string or invalid JSON is 400 invalid_body.
func decodeObject(w http.ResponseWriter, r *http.Request, dst any) bool {
	body, tooLarge := readBody(r)
	if tooLarge {
		writeError(w, http.StatusRequestEntityTooLarge, "too_large")
		return false
	}
	if trimmed := bytes.TrimSpace(body); len(trimmed) == 0 || trimmed[0] != '{' || json.Unmarshal(trimmed, dst) != nil {
		writeError(w, http.StatusBadRequest, "invalid_body")
		return false
	}
	return true
}

// tripViewContentType marks a successful trip-view response. The browser suite and the web client depend on the exact value.
const tripViewContentType = "application/json; trips=trip-view"

type tripViewOut struct {
	Trip  tripOut   `json:"trip"`
	Items []itemOut `json:"items"`
	Types []typeOut `json:"types"`
	// Members is every person on the trip, owner first, for every role that can read it.
	Members []memberOut `json:"members"`
	// Ideas is every idea of the trip in creation order, never null; can_edit is for the caller.
	Ideas []ideaOut `json:"ideas"`
	// Choices is every choice of the trip, never null; a degenerate one is still listed (the client treats it as plain plans).
	Choices []choiceOut `json:"choices"`
	// Marks is every "I'm in" of a current member on an option or an idea, never null.
	Marks []viewMarkOut `json:"marks"`
	// Todos is every to-do of the trip in id order, never null.
	Todos []todoOut `json:"todos"`
}

// writeTripViewJSON writes the 200 body with the trip-view content type; an encode failure is the plain 500 of writeJSON.
func writeTripViewJSON(w http.ResponseWriter, v tripViewOut) {
	var buf bytes.Buffer
	if err := json.NewEncoder(&buf).Encode(v); err != nil {
		writeError(w, http.StatusInternalServerError, "internal")
		return
	}
	w.Header().Set("Content-Type", tripViewContentType)
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(buf.Bytes())
}

func (s *Server) handleTripView(w http.ResponseWriter, r *http.Request) {
	email, ok := s.email(w, r)
	if !ok {
		return
	}
	tripID, ok := parseTripID(w, r)
	if !ok {
		return
	}
	v, err := s.Items.View(r.Context(), email, tripID)
	if err != nil {
		s.writeTripError(w, r, "view trip", err)
		return
	}
	out := tripViewOut{Trip: tripJSON(v.Trip), Items: make([]itemOut, 0, len(v.Items)), Types: make([]typeOut, 0, len(v.Types)), Members: v.Members,
		Ideas: make([]ideaOut, 0, len(v.Ideas)), Choices: v.Choices, Marks: v.Marks, Todos: v.Todos}
	if out.Todos == nil {
		out.Todos = []todoOut{}
	}
	if out.Choices == nil {
		out.Choices = []choiceOut{}
	}
	if out.Marks == nil {
		out.Marks = []viewMarkOut{}
	}
	if out.Members == nil {
		out.Members = []memberOut{}
	}
	for _, i := range v.Ideas {
		out.Ideas = append(out.Ideas, ideaOutFor(i, v.Trip.Role, email, v.AuthorNames))
	}
	for _, it := range v.Items {
		out.Items = append(out.Items, itemJSON(it))
	}
	for _, t := range v.Types {
		out.Types = append(out.Types, typeJSON(t))
	}
	writeTripViewJSON(w, out)
}

// ---- custom type handlers --------------------------------------------------------------------------------------------------

func (s *Server) handleTypeList(w http.ResponseWriter, r *http.Request) {
	email, ok := s.email(w, r)
	if !ok {
		return
	}
	tripID, ok := parseTripID(w, r)
	if !ok {
		return
	}
	types, err := s.Items.ListTypes(r.Context(), email, tripID)
	if err != nil {
		s.writeItemError(w, r, "list types", err)
		return
	}
	out := make([]typeOut, 0, len(types))
	for _, t := range types {
		out = append(out, typeJSON(t))
	}
	writeJSON(w, http.StatusOK, map[string][]typeOut{"types": out})
}

func (s *Server) handleTypeCreate(w http.ResponseWriter, r *http.Request) {
	email, ok := s.email(w, r)
	if !ok {
		return
	}
	tripID, ok := parseTripID(w, r)
	if !ok {
		return
	}
	var req typeRequest
	if !decodeObject(w, r, &req) {
		return
	}
	t, err := s.Items.CreateType(r.Context(), email, tripID, req)
	if err != nil {
		s.writeItemError(w, r, "create type", err)
		return
	}
	writeJSON(w, http.StatusCreated, map[string]typeOut{"type": typeJSON(t)})
}

func (s *Server) handleTypeUpdate(w http.ResponseWriter, r *http.Request) {
	email, ok := s.email(w, r)
	if !ok {
		return
	}
	tripID, ok := parseTripID(w, r)
	if !ok {
		return
	}
	var req typeRequest
	if !decodeObject(w, r, &req) {
		return
	}
	typeID, ok := parseRecordID(w, r, "typeID")
	if !ok {
		return
	}
	t, err := s.Items.UpdateType(r.Context(), email, tripID, typeID, req)
	if err != nil {
		s.writeItemError(w, r, "update type", err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]typeOut{"type": typeJSON(t)})
}

func (s *Server) handleTypeDelete(w http.ResponseWriter, r *http.Request) {
	email, ok := s.email(w, r)
	if !ok {
		return
	}
	tripID, ok := parseTripID(w, r)
	if !ok {
		return
	}
	var req typeRequest
	if !decodeObject(w, r, &req) {
		return
	}
	typeID, ok := parseRecordID(w, r, "typeID")
	if !ok {
		return
	}
	if err := s.Items.DeleteType(r.Context(), email, tripID, typeID, req); err != nil {
		s.writeItemError(w, r, "delete type", err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// ---- item handlers ---------------------------------------------------------------------------------------------------------

func (s *Server) handleItemList(w http.ResponseWriter, r *http.Request) {
	email, ok := s.email(w, r)
	if !ok {
		return
	}
	tripID, ok := parseTripID(w, r)
	if !ok {
		return
	}
	items, err := s.Items.ListItems(r.Context(), email, tripID)
	if err != nil {
		s.writeItemError(w, r, "list items", err)
		return
	}
	out := make([]itemOut, 0, len(items))
	for _, it := range items {
		out = append(out, itemJSON(it))
	}
	writeJSON(w, http.StatusOK, map[string][]itemOut{"items": out})
}

func (s *Server) handleItemCreate(w http.ResponseWriter, r *http.Request) {
	email, ok := s.email(w, r)
	if !ok {
		return
	}
	tripID, ok := parseTripID(w, r)
	if !ok {
		return
	}
	var req itemRequest
	if !decodeObject(w, r, &req) {
		return
	}
	it, err := s.Items.CreateItem(r.Context(), email, tripID, req)
	if err != nil {
		s.writeItemError(w, r, "create item", err)
		return
	}
	writeJSON(w, http.StatusCreated, map[string]itemOut{"item": itemJSON(it)})
}

func (s *Server) handleItemUpdate(w http.ResponseWriter, r *http.Request) {
	email, ok := s.email(w, r)
	if !ok {
		return
	}
	tripID, ok := parseTripID(w, r)
	if !ok {
		return
	}
	var req itemRequest
	if !decodeObject(w, r, &req) {
		return
	}
	itemID, ok := parseRecordID(w, r, "itemID")
	if !ok {
		return
	}
	it, err := s.Items.UpdateItem(r.Context(), email, tripID, itemID, req)
	if err != nil {
		s.writeItemError(w, r, "update item", err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]itemOut{"item": itemJSON(it)})
}

func (s *Server) handleItemDelete(w http.ResponseWriter, r *http.Request) {
	email, ok := s.email(w, r)
	if !ok {
		return
	}
	tripID, ok := parseTripID(w, r)
	if !ok {
		return
	}
	var req itemRequest
	if !decodeObject(w, r, &req) {
		return
	}
	itemID, ok := parseRecordID(w, r, "itemID")
	if !ok {
		return
	}
	if err := s.Items.DeleteItem(r.Context(), email, tripID, itemID, req); err != nil {
		s.writeItemError(w, r, "delete item", err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// ---- errors ----------------------------------------------------------------------------------------------------------------

// ideaRefOut is the contract's ideaRef JSON; day is null for an item or Anytime idea.
type ideaRefOut struct {
	ID    int64   `json:"id"`
	Title string  `json:"title"`
	Day   *string `json:"day"`
}

// writeRecordsInUse answers 409 with the refusal code and the items and ideas it names (both arrays always present).
// writeTripError uses it too, for a trip PUT refused by stranded items or ideas.
func writeRecordsInUse(w http.ResponseWriter, e *recordsInUseError) {
	refs := make([]itemRefOut, 0, len(e.items))
	for _, it := range e.items {
		refs = append(refs, itemRefJSON(it))
	}
	ideas := make([]ideaRefOut, 0, len(e.ideas))
	for _, i := range e.ideas {
		out := ideaRefOut{ID: i.ID, Title: i.Title}
		if i.Day.Valid {
			day := i.Day.Time.Format(dateLayout)
			out.Day = &day
		}
		ideas = append(ideas, out)
	}
	writeJSON(w, http.StatusConflict, map[string]any{"error": e.code, "items": refs, "ideas": ideas})
}

// writeItemError maps an item or type service error to its status and code and falls back to writeTripError for the rest
// (validation, role, trip-not-found, internal). A conflict is logged with ids and versions only, never a name or title.
func (s *Server) writeItemError(w http.ResponseWriter, r *http.Request, op string, err error) {
	var rc *recordConflictError
	var ru *recordsInUseError
	var ic *itemInChoiceError
	switch {
	case errors.Is(err, errUndoInChoice):
		writeError(w, http.StatusConflict, "undo_in_choice")
	case errors.As(err, &ic):
		titles := ic.titles
		if titles == nil {
			titles = []string{}
		}
		writeJSON(w, http.StatusConflict, map[string]any{"error": "item_in_choice",
			"choice": map[string]any{"id": ic.choiceID, "titles": titles}})
	case errors.Is(err, errItemGone):
		writeError(w, http.StatusGone, "item_gone")
	case errors.Is(err, errTooManyTypes):
		writeError(w, http.StatusConflict, "too_many_types")
	case errors.Is(err, errTooManyItems):
		writeError(w, http.StatusConflict, "too_many_items")
	case errors.Is(err, errTooManyIdeas):
		writeError(w, http.StatusConflict, "too_many_ideas")
	case errors.Is(err, errUndoUnavailable):
		writeError(w, http.StatusConflict, "undo_unavailable")
	case errors.Is(err, errAnchorGone):
		writeError(w, http.StatusConflict, "anchor_gone")
	case errors.Is(err, errDuplicateType):
		writeError(w, http.StatusConflict, "duplicate_type")
	case errors.As(err, &rc):
		s.Logger.Info(rc.kind+" version conflict", "trip_id", rc.tripID, "record_id", rc.recordID, "expected", rc.expected,
			"current", rc.currentVersion, "op", op)
		writeConflict(w, rc.current)
	case errors.As(err, &ru):
		writeRecordsInUse(w, ru)
	default:
		s.writeTripError(w, r, op, err)
	}
}
