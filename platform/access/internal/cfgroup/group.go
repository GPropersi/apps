// Package cfgroup is a fail-closed client for one Cloudflare Access Group plus pure helpers that edit only the plain
// email include rules. Every other rule is opaque raw JSON that round-trips unchanged and in order.
package cfgroup

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
)

// Group is a Cloudflare Access Group. Include, Exclude and Require hold raw rule JSON so rules this package does not
// understand survive a PUT untouched. extra keeps unknown top-level result fields (never sent on PUT).
type Group struct {
	ID        string
	Name      string
	Include   []json.RawMessage
	Exclude   []json.RawMessage
	Require   []json.RawMessage
	IsDefault *bool
	extra     map[string]json.RawMessage
}

// putBody is the exact PUT payload: arrays are never null, is_default only when the GET had it, and id, created_at
// and updated_at are never sent.
type putBody struct {
	Name      string            `json:"name"`
	Include   []json.RawMessage `json:"include"`
	Exclude   []json.RawMessage `json:"exclude"`
	Require   []json.RawMessage `json:"require"`
	IsDefault *bool             `json:"is_default,omitempty"`
}

func nonNil(in []json.RawMessage) []json.RawMessage {
	out := make([]json.RawMessage, len(in))
	copy(out, in)
	return out
}

// encodePut returns the PUT request body for g.
func encodePut(g Group) ([]byte, error) {
	if g.Name == "" {
		return nil, errors.New("group name is empty")
	}
	return json.Marshal(putBody{
		Name:      g.Name,
		Include:   nonNil(g.Include),
		Exclude:   nonNil(g.Exclude),
		Require:   nonNil(g.Require),
		IsDefault: g.IsDefault,
	})
}

func decodeRules(field string, raw json.RawMessage, present bool, required bool) ([]json.RawMessage, error) {
	if !present || bytes.Equal(bytes.TrimSpace(raw), []byte("null")) {
		if required {
			return nil, fmt.Errorf("%w: group result has no %s array", ErrUnparseable, field)
		}
		return []json.RawMessage{}, nil
	}
	var rules []json.RawMessage
	if err := json.Unmarshal(raw, &rules); err != nil {
		return nil, fmt.Errorf("%w: group %s is not an array", ErrUnparseable, field)
	}
	if rules == nil {
		rules = []json.RawMessage{}
	}
	return rules, nil
}

// decodeGroup parses the envelope's result object.
func decodeGroup(result json.RawMessage) (Group, error) {
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(result, &fields); err != nil || fields == nil {
		return Group{}, fmt.Errorf("%w: group result is not an object", ErrUnparseable)
	}
	var g Group
	if raw, ok := fields["id"]; ok {
		if err := json.Unmarshal(raw, &g.ID); err != nil {
			return Group{}, fmt.Errorf("%w: group id is not a string", ErrUnparseable)
		}
	}
	if raw, ok := fields["name"]; ok {
		if err := json.Unmarshal(raw, &g.Name); err != nil {
			return Group{}, fmt.Errorf("%w: group name is not a string", ErrUnparseable)
		}
	}
	if g.Name == "" {
		return Group{}, fmt.Errorf("%w: group has no name", ErrUnparseable)
	}
	var err error
	raw, ok := fields["include"]
	if g.Include, err = decodeRules("include", raw, ok, true); err != nil {
		return Group{}, err
	}
	raw, ok = fields["exclude"]
	if g.Exclude, err = decodeRules("exclude", raw, ok, false); err != nil {
		return Group{}, err
	}
	raw, ok = fields["require"]
	if g.Require, err = decodeRules("require", raw, ok, false); err != nil {
		return Group{}, err
	}
	if raw, ok := fields["is_default"]; ok && !bytes.Equal(bytes.TrimSpace(raw), []byte("null")) {
		var b bool
		if err := json.Unmarshal(raw, &b); err != nil {
			return Group{}, fmt.Errorf("%w: group is_default is not a bool", ErrUnparseable)
		}
		g.IsDefault = &b
	}
	g.extra = map[string]json.RawMessage{}
	for k, v := range fields {
		switch k {
		case "id", "name", "include", "exclude", "require", "is_default":
		default:
			g.extra[k] = v
		}
	}
	return g, nil
}

// Typed errors. None of them ever carries the token, the Authorization header or the request.
var (
	// ErrUnparseable means the response was not the expected Cloudflare envelope (or exceeded the size cap).
	ErrUnparseable = errors.New("cloudflare: unparseable response")
	// ErrIDMismatch means result.id was not the requested group id.
	ErrIDMismatch = errors.New("cloudflare: result id does not match the requested group")
)

// APIError is a non-2xx response or a 2xx with success:false.
type APIError struct {
	Status   int
	Codes    []int
	Messages []string
}

func (e *APIError) Error() string {
	s := fmt.Sprintf("cloudflare: API error status %d", e.Status)
	for i, m := range e.Messages {
		code := 0
		if i < len(e.Codes) {
			code = e.Codes[i]
		}
		s += fmt.Sprintf("; code %d: %s", code, m)
	}
	return s
}
