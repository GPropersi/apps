package app

import (
	"net/http"
	"strings"
	"time"

	"github.com/gpropersi/apps/apps/trips/internal/app/db"
)

// ideaOut is the one rendering of an idea. item_id and day are both null for an Anytime idea; author_email is null for a
// former member; author_name is the author's stored display name, null when they have none or are a former member;
// can_edit is true when the requesting person may change or delete it (canEditIdea).
type ideaOut struct {
	ID           int64   `json:"id"`
	Type         string  `json:"type"`
	CustomTypeID *int64  `json:"custom_type_id"`
	Title        string  `json:"title"`
	Note         string  `json:"note"`
	ItemID       *int64  `json:"item_id"`
	Day          *string `json:"day"`
	AuthorEmail  *string `json:"author_email"`
	AuthorName   *string `json:"author_name"`
	CanEdit      bool    `json:"can_edit"`
	Version      int64   `json:"version"`
	UpdatedAt    string  `json:"updated_at"`
}

// ideaOutFor renders an idea for the person with role rl and email actor. names maps lower-cased author emails to display
// names; a nil map renders every author_name null.
func ideaOutFor(i db.Idea, rl role, actor string, names map[string]string) ideaOut {
	out := ideaOut{ID: i.ID, Type: i.Type, Title: i.Title, Note: i.Note, Day: dateString(i.Day), CanEdit: canEditIdea(rl, actor, i),
		Version: i.Version, UpdatedAt: i.UpdatedAt.Time.UTC().Format(time.RFC3339)}
	if i.CustomTypeID.Valid {
		id := i.CustomTypeID.Int64
		out.CustomTypeID = &id
	}
	if i.ItemID.Valid {
		id := i.ItemID.Int64
		out.ItemID = &id
	}
	if i.AuthorEmail.Valid {
		email := i.AuthorEmail.String
		out.AuthorEmail = textString(i.AuthorEmail)
		if name, ok := names[strings.ToLower(email)]; ok && name != "" {
			out.AuthorName = &name
		}
	}
	return out
}

func (r ideaResult) out() ideaOut { return ideaOutFor(r.Idea, r.Role, r.Actor, r.Names) }

// ---- handlers ------------------------------------------------------------------------------------------------------------

func (s *Server) handleIdeaCreate(w http.ResponseWriter, r *http.Request) {
	email, ok := s.email(w, r)
	if !ok {
		return
	}
	tripID, ok := parseTripID(w, r)
	if !ok {
		return
	}
	var req ideaRequest
	if !decodeObject(w, r, &req) {
		return
	}
	res, err := s.Ideas.CreateIdea(r.Context(), email, tripID, req)
	if err != nil {
		s.writeItemError(w, r, "create idea", err)
		return
	}
	writeJSON(w, http.StatusCreated, map[string]ideaOut{"idea": res.out()})
}

func (s *Server) handleIdeaUpdate(w http.ResponseWriter, r *http.Request) {
	email, ok := s.email(w, r)
	if !ok {
		return
	}
	tripID, ok := parseTripID(w, r)
	if !ok {
		return
	}
	var req ideaRequest
	if !decodeObject(w, r, &req) {
		return
	}
	ideaID, ok := parseRecordID(w, r, "ideaID")
	if !ok {
		return
	}
	res, err := s.Ideas.UpdateIdea(r.Context(), email, tripID, ideaID, req)
	if err != nil {
		s.writeItemError(w, r, "update idea", err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]ideaOut{"idea": res.out()})
}

func (s *Server) handleIdeaAddToPlan(w http.ResponseWriter, r *http.Request) {
	email, ok := s.email(w, r)
	if !ok {
		return
	}
	tripID, ok := parseTripID(w, r)
	if !ok {
		return
	}
	var req addToPlanRequest
	if !decodeObject(w, r, &req) {
		return
	}
	ideaID, ok := parseRecordID(w, r, "ideaID")
	if !ok {
		return
	}
	it, cleared, err := s.Ideas.AddToPlan(r.Context(), email, tripID, ideaID, req)
	if err != nil {
		s.writeItemError(w, r, "add idea to plan", err)
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{"item": itemJSON(it), "cleared_marks": cleared})
}

func (s *Server) handleItemUndoAddToPlan(w http.ResponseWriter, r *http.Request) {
	email, ok := s.email(w, r)
	if !ok {
		return
	}
	tripID, ok := parseTripID(w, r)
	if !ok {
		return
	}
	var req struct{}
	if !decodeObject(w, r, &req) {
		return
	}
	itemID, ok := parseRecordID(w, r, "itemID")
	if !ok {
		return
	}
	res, err := s.Ideas.UndoAddToPlan(r.Context(), email, tripID, itemID)
	if err != nil {
		s.writeItemError(w, r, "undo add to plan", err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]ideaOut{"idea": res.out()})
}

func (s *Server) handleIdeaDelete(w http.ResponseWriter, r *http.Request) {
	email, ok := s.email(w, r)
	if !ok {
		return
	}
	tripID, ok := parseTripID(w, r)
	if !ok {
		return
	}
	var req ideaRequest
	if !decodeObject(w, r, &req) {
		return
	}
	ideaID, ok := parseRecordID(w, r, "ideaID")
	if !ok {
		return
	}
	if err := s.Ideas.DeleteIdea(r.Context(), email, tripID, ideaID, req); err != nil {
		s.writeItemError(w, r, "delete idea", err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
