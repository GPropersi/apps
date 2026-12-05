// Package cftest is a fake Cloudflare Access Group API for tests (CLI, membership and portal tests import it). It is
// not copied into any build image. It deliberately imports only the standard library. The stored group is a map, so
// response key order is alphabetical: compare canonical JSON, never raw bytes.
package cftest

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

// Request is one logged request. Seq counts every request, MethodSeq counts requests of the same method (1-based).
type Request struct {
	Method     string
	Path       string
	AuthHeader string
	Body       string
	Seq        int
	MethodSeq  int
}

// Reply is a canned response a hook returns instead of the normal behavior.
type Reply struct {
	Status   int // 0 means 200
	Body     string
	Location string
	// Apply applies a PUT to the stored group before sending this reply (a write that "failed" after landing).
	Apply bool
	// Delay waits before replying (timeout tests).
	Delay time.Duration
}

// Fake holds one in-memory group behind an httptest server. A PUT that is not a well-formed Cloudflare update (any
// of include/exclude/require missing or not an array, or id/created_at/updated_at present) is answered 400 and
// reported to the test with t.Errorf, so every later step that PUTs gets the body-shape check for free.
type Fake struct {
	Server    *httptest.Server
	Token     string
	AccountID string
	GroupID   string

	t         testing.TB
	mu        sync.Mutex
	result    map[string]json.RawMessage
	reqs      []Request
	intercept func(Request) *Reply
	count     int
	methods   map[string]int
}

// New starts a fake whose group result is the JSON object resultJSON (its id is forced to groupID).
func New(t testing.TB, token, accountID, groupID, resultJSON string) *Fake {
	t.Helper()
	f := &Fake{t: t, Token: token, AccountID: accountID, GroupID: groupID, methods: map[string]int{}}
	f.SetStored(resultJSON)
	f.Server = httptest.NewServer(http.HandlerFunc(f.handle))
	t.Cleanup(f.Server.Close)
	return f
}

// URL is the base URL to inject (the fake serves {URL}/accounts/...).
func (f *Fake) URL() string { return f.Server.URL }

// SetStored replaces the stored group (a person editing in the dashboard); its id is forced to the group id.
func (f *Fake) SetStored(resultJSON string) {
	m := map[string]json.RawMessage{}
	if err := json.Unmarshal([]byte(resultJSON), &m); err != nil {
		f.t.Fatalf("cftest: bad group JSON: %v", err)
	}
	m["id"] = json.RawMessage(strconv.Quote(f.GroupID))
	f.mu.Lock()
	defer f.mu.Unlock()
	f.result = m
}

// SetIntercept installs a hook called (without the fake's lock held, so it may call the fake's accessors) for every
// request; a non-nil Reply replaces the normal handling. A nil hook removes it.
func (f *Fake) SetIntercept(h func(Request) *Reply) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.intercept = h
}

// Requests returns a copy of the request log.
func (f *Fake) Requests() []Request {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]Request(nil), f.reqs...)
}

// Stored returns the current stored group as raw top-level fields.
func (f *Fake) Stored() map[string]json.RawMessage {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make(map[string]json.RawMessage, len(f.result))
	for k, v := range f.result {
		out[k] = v
	}
	return out
}

func writeJSON(w http.ResponseWriter, status int, body string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_, _ = io.WriteString(w, body)
}

func fail(code int, msg string) string {
	return `{"success":false,"errors":[{"code":` + strconv.Itoa(code) + `,"message":` + strconv.Quote(msg) + `}],"messages":[],"result":null}`
}

func (f *Fake) handle(w http.ResponseWriter, r *http.Request) {
	raw, _ := io.ReadAll(r.Body)
	req := Request{Method: r.Method, Path: r.URL.Path, AuthHeader: r.Header.Get("Authorization"), Body: string(raw)}
	f.mu.Lock()
	f.count++
	f.methods[req.Method]++
	req.Seq, req.MethodSeq = f.count, f.methods[req.Method]
	f.reqs = append(f.reqs, req)
	hook := f.intercept
	f.mu.Unlock()

	if req.AuthHeader != "Bearer "+f.Token {
		f.t.Errorf("cftest: %s request without the expected bearer token", req.Method)
	}
	if hook != nil {
		if rep := hook(req); rep != nil {
			if rep.Delay > 0 {
				time.Sleep(rep.Delay)
			}
			if rep.Apply && req.Method == http.MethodPut {
				f.mu.Lock()
				_, _, _ = f.applyPut(raw)
				f.mu.Unlock()
			}
			if rep.Location != "" {
				w.Header().Set("Location", rep.Location)
			}
			status := rep.Status
			if status == 0 {
				status = http.StatusOK
			}
			writeJSON(w, status, rep.Body)
			return
		}
	}

	f.mu.Lock()
	defer f.mu.Unlock()
	if req.AuthHeader != "Bearer "+f.Token {
		writeJSON(w, http.StatusUnauthorized, fail(10000, "Authentication error"))
		return
	}
	if req.Path != "/accounts/"+f.AccountID+"/access/groups/"+f.GroupID {
		writeJSON(w, http.StatusNotFound, fail(7003, "No route"))
		return
	}
	switch r.Method {
	case http.MethodGet:
	case http.MethodPut:
		status, code, msg := f.applyPut(raw)
		if status != http.StatusOK {
			f.t.Errorf("cftest: malformed PUT: %s", msg)
			writeJSON(w, status, fail(code, msg))
			return
		}
	default:
		writeJSON(w, http.StatusMethodNotAllowed, fail(1000, "method not allowed"))
		return
	}
	res, _ := json.Marshal(f.result)
	writeJSON(w, http.StatusOK, `{"success":true,"errors":[],"messages":[],"result":`+string(res)+`}`)
}

// applyPut validates and applies a PUT body to the stored group. The caller holds f.mu.
func (f *Fake) applyPut(raw []byte) (status, code int, msg string) {
	var in map[string]json.RawMessage
	if err := json.Unmarshal(raw, &in); err != nil {
		return http.StatusBadRequest, 1001, "bad json"
	}
	for _, k := range []string{"id", "created_at", "updated_at"} {
		if _, ok := in[k]; ok {
			return http.StatusBadRequest, 1003, k + " must not be sent"
		}
	}
	name, ok := in["name"]
	if !ok || strings.TrimSpace(string(name)) == `""` {
		return http.StatusBadRequest, 1002, "name required"
	}
	for _, k := range []string{"include", "exclude", "require"} {
		v, ok := in[k]
		if !ok || !strings.HasPrefix(strings.TrimSpace(string(v)), "[") {
			return http.StatusBadRequest, 1002, k + " must be an array"
		}
	}
	f.result["name"] = name
	for _, k := range []string{"include", "exclude", "require"} {
		f.result[k] = in[k]
	}
	if v, ok := in["is_default"]; ok {
		f.result["is_default"] = v
	}
	return http.StatusOK, 0, ""
}
