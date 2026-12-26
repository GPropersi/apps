package app

import (
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

// bodyError is a body-level failure: the status and code to answer, and the JSON key at fault ("" when none).
type bodyError struct {
	status int
	code   string
	field  string
}

// write answers the failure: 413 too_large, or 400 invalid with the optional field.
func (e *bodyError) write(w http.ResponseWriter) {
	if e.status == http.StatusBadRequest {
		writeInvalid(w, e.field)
		return
	}
	writeError(w, e.status, e.code)
}

// object is a decoded JSON request object: every key with its raw value, not yet typed.
type object map[string]json.RawMessage

// decodeObject reads the capped request body as exactly one JSON object whose keys are all in allowed. It answers, in
// this order: 413 too_large (the MaxBytesReader cap, which a chunked body reaches only here), 400 invalid for invalid
// UTF-8, a non-object, `null`, an array, trailing data or a second value (no field), and 400 invalid naming the
// lexicographically smallest key outside allowed. Typing and null handling are per key, through object.value, so the
// handler can report the first failure in its published check order.
func decodeObject(r *http.Request, allowed ...string) (object, *bodyError) {
	body, tooLarge := readBody(r)
	if tooLarge {
		return nil, &bodyError{status: http.StatusRequestEntityTooLarge, code: "too_large"}
	}
	if !utf8.Valid(body) {
		return nil, &bodyError{status: http.StatusBadRequest, code: "invalid"}
	}
	if t := strings.TrimLeft(string(body), " \t\r\n"); !strings.HasPrefix(t, "{") {
		return nil, &bodyError{status: http.StatusBadRequest, code: "invalid"}
	}
	var o object
	if err := json.Unmarshal(body, &o); err != nil {
		return nil, &bodyError{status: http.StatusBadRequest, code: "invalid"}
	}
	var unknown []string
	for k := range o {
		if !slices.Contains(allowed, k) {
			unknown = append(unknown, k)
		}
	}
	if len(unknown) > 0 {
		slices.Sort(unknown)
		return nil, &bodyError{status: http.StatusBadRequest, code: "invalid", field: unknown[0]}
	}
	return o, nil
}

// valueState is what object.value found for a key.
type valueState int

const (
	valueAbsent valueState = iota // the key is not in the body
	valueNull                     // an explicit null, allowed for this key
	valueSet                      // the key holds a value of dst's type
	valueBad                      // an explicit null where none is allowed, or a type mismatch or out-of-range number
)

// value types one key into dst (a pointer). An explicit null is valueNull when nullOK and valueBad otherwise.
func (o object) value(key string, nullOK bool, dst any) valueState {
	raw, ok := o[key]
	if !ok {
		return valueAbsent
	}
	if string(raw) == "null" {
		if nullOK {
			return valueNull
		}
		return valueBad
	}
	if err := json.Unmarshal(raw, dst); err != nil {
		return valueBad
	}
	return valueSet
}

// writeInvalid answers 400 {"error":"invalid"} and, when field is not empty, {"field":"<json key>"}.
func writeInvalid(w http.ResponseWriter, field string) {
	body := map[string]string{"error": "invalid"}
	if field != "" {
		body["field"] = field
	}
	writeJSON(w, http.StatusBadRequest, body)
}

// pathID reads the {id} URL parameter as an int64 >= 1. Anything else answers 404 not_found and reports false.
func pathID(w http.ResponseWriter, r *http.Request) (int64, bool) {
	s := chi.URLParam(r, "id")
	id, err := strconv.ParseInt(s, 10, 64)
	if err != nil || id < 1 || strings.TrimLeft(s, "0123456789") != "" {
		writeError(w, http.StatusNotFound, "not_found")
		return 0, false
	}
	return id, true
}

// classifyDBError maps a write error to the response: a check violation (23514) of a constraint named items_* is
// 400 invalid (a backstop behind the Go validation); every other error is 500 internal.
func classifyDBError(err error) (status int, code string) {
	var pe *pgconn.PgError
	if errors.As(err, &pe) && pe.Code == "23514" && strings.HasPrefix(pe.ConstraintName, "items_") {
		return http.StatusBadRequest, "invalid"
	}
	return http.StatusInternalServerError, "internal"
}
