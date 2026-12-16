package main

import (
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
)

// maxBodyBytes is the request body limit; a larger body is a 413 (and still recorded).
const maxBodyBytes = 64 << 10

// maxRememberedKeys bounds the idempotency memory so a long-running sink cannot grow without limit.
const maxRememberedKeys = 100000

// sink answers like 4irl-notifs delivery-api for the calls the platform's NotifsClient makes, sends nothing, and
// records each request.
type sink struct {
	rec *recorder
	log *slog.Logger

	mu   sync.Mutex
	seq  int64
	keys map[string]struct{}
	// dests are the personal destination ids created through this process, per app id, so a lookup reports them as
	// deliverable (an app that stored one must not see it as gone).
	dests  map[string]map[int64]struct{}
	nextID int64
}

func newSink(rec *recorder, log *slog.Logger) *sink {
	// Destination ids start from a per-process base so a restarted sink never reuses an id an app may still hold. The
	// dests memory is per process: after a restart, lookup no longer lists earlier ids (an instance lives 2 h at most,
	// and its sink is restarted only with it).
	return &sink{rec: rec, log: log, keys: map[string]struct{}{}, dests: map[string]map[int64]struct{}{},
		nextID: time.Now().Unix() % 1000000000 * 1000}
}

func writeJSON(w http.ResponseWriter, status int, body string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_, _ = io.WriteString(w, body)
}

// ServeHTTP implements http.Handler.
func (s *sink) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path == "/healthz" && r.Method == http.MethodGet {
		writeJSON(w, http.StatusOK, `{"ok":true}`)
		return
	}
	e := entry{Method: r.Method, Path: r.URL.Path}

	if rest, ok := strings.CutPrefix(r.URL.Path, "/v1/apps/"); ok {
		e.AppID, _, _ = strings.Cut(rest, "/")
	}

	raw, err := io.ReadAll(io.LimitReader(r.Body, maxBodyBytes+1))
	status, resp := http.StatusOK, ""
	switch {
	case err != nil:
		status, resp = http.StatusBadRequest, `{"error":"unreadable body"}`
	case len(raw) > maxBodyBytes:
		// Drain a bounded amount so the client sees the 413 rather than a reset.
		_, _ = io.Copy(io.Discard, io.LimitReader(r.Body, 1<<20))
		status, resp = http.StatusRequestEntityTooLarge, `{"error":"request too large"}`
	default:
		status, resp = s.route(r.Method, r.URL.Path, raw, &e)
	}
	e.Status = status

	// Record before answering, so a caller that has its answer can already read the line.
	if err := s.rec.add(e); err != nil {
		s.log.Error("record write failed", "err", err.Error())
	}
	s.log.Info("request", "method", e.Method, "path", cell(e.Path), "status", status)
	writeJSON(w, status, resp)
}

func (s *sink) route(method, path string, raw []byte, e *entry) (int, string) {
	const notFound = `{"error":"not found"}`
	if path == "/v1/messages" {
		if method != http.MethodPost {
			return http.StatusNotFound, notFound
		}
		return s.message(raw, e)
	}
	rest, ok := strings.CutPrefix(path, "/v1/apps/")
	if !ok {
		return http.StatusNotFound, notFound
	}
	appID, op, ok := strings.Cut(rest, "/")
	if !ok || appID == "" {
		return http.StatusNotFound, notFound
	}
	e.AppID = appID
	switch {
	case method == http.MethodPost && op == "ntfy-publisher":
		return http.StatusOK, `{}`
	case method == http.MethodPost && op == "provision":
		return http.StatusOK, `{"user_id":"sink-user","person_hash":"sink-person","password":""}`
	case method == http.MethodPost && op == "reset-password":
		return http.StatusOK, `{"user_id":"sink-user","password":"sink-password"}`
	case method == http.MethodPost && op == "personal-destinations":
		s.mu.Lock()
		s.nextID++
		id := s.nextID
		if s.dests[appID] == nil {
			s.dests[appID] = map[int64]struct{}{}
		}
		s.dests[appID][id] = struct{}{}
		s.mu.Unlock()
		return http.StatusOK, fmt.Sprintf(`{"personal_destination":{"id":%d}}`, id)
	case method == http.MethodPost && op == "personal-destinations/lookup":
		return http.StatusOK, s.lookup(appID)
	case method == http.MethodDelete && strings.HasPrefix(op, "personal-destinations/"):
		id, err := strconv.ParseInt(strings.TrimPrefix(op, "personal-destinations/"), 10, 64)
		if err != nil {
			return http.StatusNotFound, notFound
		}
		s.mu.Lock()
		delete(s.dests[appID], id)
		s.mu.Unlock()
		return http.StatusOK, `{}`
	}
	return http.StatusNotFound, notFound
}

func (s *sink) lookup(appID string) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	items := make([]string, 0, len(s.dests[appID]))
	for id := range s.dests[appID] {
		items = append(items, fmt.Sprintf(`{"id":%d,"enabled":true,"opted_in":true}`, id))
	}
	return `{"personal_destinations":[` + strings.Join(items, ",") + `]}`
}

// message handles POST /v1/messages: it records the request's identifying fields and answers like delivery-api, with
// duplicate true for an idempotency key already seen by this process.
func (s *sink) message(raw []byte, e *entry) (int, string) {
	var req struct {
		AppID          string `json:"app_id"`
		IdempotencyKey string `json:"idempotency_key"`
		Display        struct {
			Title string `json:"title"`
			Body  string `json:"body"`
		} `json:"display"`
	}
	if err := json.Unmarshal(raw, &req); err != nil {
		return http.StatusBadRequest, `{"error":"invalid JSON body"}`
	}
	e.AppID, e.IdempotencyKey, e.Title, e.Body = req.AppID, req.IdempotencyKey, req.Display.Title, req.Display.Body

	s.mu.Lock()
	defer s.mu.Unlock()
	s.seq++
	dup := false
	if req.IdempotencyKey != "" {
		if _, seen := s.keys[req.IdempotencyKey]; seen {
			dup = true
		} else {
			if len(s.keys) >= maxRememberedKeys {
				s.keys = map[string]struct{}{}
			}
			s.keys[req.IdempotencyKey] = struct{}{}
		}
	}
	return http.StatusOK, fmt.Sprintf(`{"message":{"message_id":"sink-%d"},"duplicate":%t}`, s.seq, dup)
}
