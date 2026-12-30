package app

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/http"
)

// membersOut is the answer of every member write: the full people list, owner first.
type membersOut struct {
	Members []memberOut `json:"members"`
}

// decodeMemberRequest reads the capped body into the raw fields. It requires a JSON object and rejects an unknown key;
// it checks no field value (that is the service's job after authorize), so a malformed body is the only 400 that
// precedes authorize.
func decodeMemberRequest(w http.ResponseWriter, r *http.Request) (memberRequest, bool) {
	body, tooLarge := readBody(r)
	if tooLarge {
		writeError(w, http.StatusRequestEntityTooLarge, "too_large")
		return memberRequest{}, false
	}
	var req memberRequest
	trimmed := bytes.TrimSpace(body)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		writeError(w, http.StatusBadRequest, "invalid_body")
		return memberRequest{}, false
	}
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&req); err != nil || dec.More() {
		writeError(w, http.StatusBadRequest, "invalid_body")
		return memberRequest{}, false
	}
	return req, true
}

// memberCall is the shared prologue of the three member handlers: identity, trip id, body.
func (s *Server) memberCall(w http.ResponseWriter, r *http.Request) (email string, tripID int64, req memberRequest, ok bool) {
	email, ok = s.email(w, r)
	if !ok {
		return "", 0, memberRequest{}, false
	}
	tripID, ok = parseTripID(w, r)
	if !ok {
		return "", 0, memberRequest{}, false
	}
	req, ok = decodeMemberRequest(w, r)
	return email, tripID, req, ok
}

func (s *Server) handleMemberAdd(w http.ResponseWriter, r *http.Request) {
	actor, tripID, req, ok := s.memberCall(w, r)
	if !ok {
		return
	}
	list, err := s.Members.Add(r.Context(), actor, tripID, req)
	if err != nil {
		s.writeMemberError(w, r, "add member", err)
		return
	}
	writeJSON(w, http.StatusCreated, membersOut{Members: list})
}

func (s *Server) handleMemberSetRole(w http.ResponseWriter, r *http.Request) {
	actor, tripID, req, ok := s.memberCall(w, r)
	if !ok {
		return
	}
	list, err := s.Members.SetRole(r.Context(), actor, tripID, req)
	if err != nil {
		s.writeMemberError(w, r, "change member role", err)
		return
	}
	writeJSON(w, http.StatusOK, membersOut{Members: list})
}

func (s *Server) handleMemberRemove(w http.ResponseWriter, r *http.Request) {
	actor, tripID, req, ok := s.memberCall(w, r)
	if !ok {
		return
	}
	// A non-string email becomes "" here and is refused as invalid_email by the service, after authorize.
	email, _ := rawString(req.Email)
	list, err := s.Members.Remove(r.Context(), actor, tripID, email)
	if err != nil {
		s.writeMemberError(w, r, "remove member", err)
		return
	}
	writeJSON(w, http.StatusOK, membersOut{Members: list})
}

// writeMemberError maps the member-only errors and falls back to writeTripError (which handles validation codes such as
// invalid_email, invalid_role and self_share, role_denied, trip_not_found and the 500).
func (s *Server) writeMemberError(w http.ResponseWriter, r *http.Request, op string, err error) {
	switch {
	case errors.Is(err, errMemberNotFound):
		writeError(w, http.StatusNotFound, "member_not_found")
	case errors.Is(err, errAlreadyMember):
		writeError(w, http.StatusConflict, "already_member")
	case errors.Is(err, errDraftNotShareable):
		writeError(w, http.StatusConflict, "draft_not_shareable")
	case errors.Is(err, errTooManyMembers):
		writeError(w, http.StatusConflict, "too_many_members")
	case errors.Is(err, errOwnerFixed):
		writeError(w, http.StatusConflict, "owner_fixed")
	default:
		s.writeTripError(w, r, op, err)
	}
}
