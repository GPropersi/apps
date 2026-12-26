package app

import (
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

func bodyReq(body string) *http.Request {
	r := httptest.NewRequest("POST", "/x", strings.NewReader(body))
	r.Body = http.MaxBytesReader(httptest.NewRecorder(), r.Body, maxBody)
	return r
}

func TestDecodeObject(t *testing.T) {
	allowed := []string{"a", "b", "n"}
	for name, c := range map[string]struct {
		body   string
		status int
		field  string
	}{
		"object":                {`{"a":1}`, 0, ""},
		"empty object":          {`{}`, 0, ""},
		"leading space":         {"  \n{\"a\":1}", 0, ""},
		"array":                 {`[{"a":1}]`, 400, ""},
		"null":                  {`null`, 400, ""},
		"string":                {`"a"`, 400, ""},
		"empty":                 {``, 400, ""},
		"trailing data":         {`{"a":1}x`, 400, ""},
		"second value":          {`{"a":1}{"a":2}`, 400, ""},
		"invalid utf8":          {"{\"a\":\"\xff\"}", 400, ""},
		"unknown key":           {`{"z":1}`, 400, "z"},
		"smallest unknown key":  {`{"z":1,"y":2,"a":3}`, 400, "y"},
		"unknown beats bad val": {`{"a":"x","zz":1}`, 400, "zz"},
		"too large":             {`{"a":"` + strings.Repeat("x", maxBody) + `"}`, 413, ""},
	} {
		o, be := decodeObject(bodyReq(c.body), allowed...)
		if c.status == 0 {
			if be != nil || o == nil {
				t.Errorf("%s: got error %+v, want an object", name, be)
			}
			continue
		}
		if be == nil || be.status != c.status || be.field != c.field {
			t.Errorf("%s: got %+v, want status %d field %q", name, be, c.status, c.field)
		}
	}
}

func TestObjectValue(t *testing.T) {
	o, be := decodeObject(bodyReq(`{"a":5,"b":null,"s":"x","f":1.5,"big":99999999999999999999}`), "a", "b", "s", "f", "big", "n")
	if be != nil {
		t.Fatal(be)
	}
	var n int
	var s string
	if got := o.value("a", false, &n); got != valueSet || n != 5 {
		t.Errorf("a = %v %d", got, n)
	}
	if got := o.value("b", false, &n); got != valueBad {
		t.Errorf("null on a non-null key = %v, want valueBad", got)
	}
	if got := o.value("b", true, &n); got != valueNull {
		t.Errorf("null on a null-allowed key = %v, want valueNull", got)
	}
	if got := o.value("n", false, &n); got != valueAbsent {
		t.Errorf("absent = %v", got)
	}
	if got := o.value("s", false, &n); got != valueBad {
		t.Errorf("string into int = %v, want valueBad", got)
	}
	if got := o.value("a", false, &s); got != valueBad {
		t.Errorf("number into string = %v, want valueBad", got)
	}
	if got := o.value("f", false, &n); got != valueBad {
		t.Errorf("float into int = %v, want valueBad", got)
	}
	if got := o.value("big", false, &n); got != valueBad {
		t.Errorf("out-of-range int = %v, want valueBad", got)
	}
}

func TestWriteInvalid(t *testing.T) {
	rec := httptest.NewRecorder()
	writeInvalid(rec, "")
	if rec.Code != 400 || strings.TrimSpace(rec.Body.String()) != `{"error":"invalid"}` {
		t.Errorf("no field = %d %s", rec.Code, rec.Body.String())
	}
	rec = httptest.NewRecorder()
	writeInvalid(rec, "name")
	if rec.Code != 400 || strings.TrimSpace(rec.Body.String()) != `{"error":"invalid","field":"name"}` {
		t.Errorf("field = %d %s", rec.Code, rec.Body.String())
	}
}

func TestPathID(t *testing.T) {
	for in, want := range map[string]int64{"1": 1, "42": 42, "0": 0, "-3": 0, "abc": 0, "": 0, "+5": 0, "1.5": 0,
		"99999999999999999999": 0} {
		r := chi.NewRouter()
		var got int64
		r.Get("/items/{id}", func(w http.ResponseWriter, req *http.Request) {
			id, ok := pathID(w, req)
			if ok {
				got = id
			}
		})
		rec := httptest.NewRecorder()
		r.ServeHTTP(rec, httptest.NewRequest("GET", "/items/"+in, nil))
		if in == "" {
			continue // "/items/" is not this route at all
		}
		if got != want {
			t.Errorf("pathID(%q) = %d, want %d", in, got, want)
		}
		if want == 0 && (rec.Code != 404 || strings.TrimSpace(rec.Body.String()) != `{"error":"not_found"}`) {
			t.Errorf("pathID(%q) answered %d %s, want 404 not_found", in, rec.Code, rec.Body.String())
		}
	}
}

func TestClassifyDBError(t *testing.T) {
	for name, c := range map[string]struct {
		err    error
		status int
		code   string
	}{
		"items check":      {&pgconn.PgError{Code: "23514", ConstraintName: "items_target_check"}, 400, "invalid"},
		"wrapped":          {fmt.Errorf("x: %w", &pgconn.PgError{Code: "23514", ConstraintName: "items_name_check"}), 400, "invalid"},
		"other check":      {&pgconn.PgError{Code: "23514", ConstraintName: "other_check"}, 500, "internal"},
		"items, not 23514": {&pgconn.PgError{Code: "23505", ConstraintName: "items_pkey"}, 500, "internal"},
		"not pg":           {errors.New("boom"), 500, "internal"},
	} {
		status, code := classifyDBError(c.err)
		if status != c.status || code != c.code {
			t.Errorf("%s: got %d %s, want %d %s", name, status, code, c.status, c.code)
		}
	}
}
