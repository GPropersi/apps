package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf8"
)

const (
	testKey      = "dak_test_key_value_0123456789"
	testClientID = "client-id-abcdef.access"
	testSecret   = "client-secret-0123456789abcdef"
	testBase     = "https://hub.example.invalid"
	testHost     = "hub.example.invalid"
)

func writeKeyFiles(t *testing.T, dir, key, base string) {
	t.Helper()
	for name, v := range map[string]string{keyFile: key, clientIDFile: testClientID, secretFile: testSecret, baseURLFile: base} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(v+"\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
}

// writeKeys makes a key directory holding the four files and returns it.
func writeKeys(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	writeKeyFiles(t, dir, testKey, testBase)
	return dir
}

func drainItems(h *Hub) []hubItem {
	var out []hubItem
	for {
		select {
		case it := <-h.out:
			out = append(out, it)
		default:
			return out
		}
	}
}

// drainSink returns the queued message texts.
func drainSink(h *Hub) []string {
	var out []string
	for _, it := range drainItems(h) {
		out = append(out, it.text)
	}
	return out
}

// syncLog is a goroutine-safe log capture.
type syncLog struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (l *syncLog) logf(f string, a ...any) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.b.WriteString(strings.TrimSpace(fmt.Sprintf(f, a...)) + "\n")
}

func (l *syncLog) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.String()
}

// fakeWaits stands in for the clock: every backoff wait is recorded and fires at once; the post timeout channel only
// fires when the test sends on it.
type fakeWaits struct {
	mu      sync.Mutex
	waits   []time.Duration
	timeout chan time.Time
	onWait  func()
}

func newFakeWaits() *fakeWaits { return &fakeWaits{timeout: make(chan time.Time, 8)} }

func (f *fakeWaits) after(d time.Duration) <-chan time.Time {
	// GUARD: a wait equal to PostTimeout is taken for the post timeout. Never give a test row a Retry-After (or
	// backoff) of exactly PostTimeout, or its retry wait is misrouted to the timeout channel.
	if d == PostTimeout {
		return f.timeout
	}
	f.mu.Lock()
	f.waits = append(f.waits, d)
	cb := f.onWait
	f.mu.Unlock()
	if cb != nil {
		cb()
		return make(chan time.Time) // never fires: the context ends the wait
	}
	c := make(chan time.Time, 1)
	c <- time.Time{}
	return c
}

func (f *fakeWaits) recorded() []time.Duration {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]time.Duration(nil), f.waits...)
}

type stub struct {
	mu      sync.Mutex
	replies []HubReply
	errs    []error
	calls   int
	bodies  [][]byte
	cfgs    []HubConfig
}

func (s *stub) post(_ context.Context, cfg HubConfig, body []byte) (HubReply, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	i := s.calls
	s.calls++
	s.bodies = append(s.bodies, body)
	s.cfgs = append(s.cfgs, cfg)
	if i < len(s.errs) && s.errs[i] != nil {
		return HubReply{}, s.errs[i]
	}
	if len(s.replies) == 0 {
		return HubReply{Status: 202}, nil
	}
	if i >= len(s.replies) {
		i = len(s.replies) - 1
	}
	return s.replies[i], nil
}

func (s *stub) count() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.calls
}

func newTestHub(t *testing.T, s *stub) (*Hub, *syncLog, *fakeWaits) {
	t.Helper()
	l := &syncLog{}
	h := NewHubWithPost(l.logf, writeKeys(t), s.post)
	fw := newFakeWaits()
	h.after = fw.after
	return h, l, fw
}

func testAlert(msg string) Alert {
	return Alert{Rule: "app", Key: "web", Message: alertPrefix + msg, At: t0}
}

type sentBody struct {
	AppID   string `json:"app_id"`
	Channel string `json:"channel"`
	Idem    string `json:"idempotency_key"`
	To      any    `json:"to"`
	Display struct {
		Title string `json:"title"`
		Body  string `json:"body"`
	} `json:"display"`
}

func parseBody(t *testing.T, b []byte) sentBody {
	t.Helper()
	var p sentBody
	if err := json.Unmarshal(b, &p); err != nil {
		t.Fatal(err)
	}
	return p
}

func TestHubPayloadShape(t *testing.T) {
	s := &stub{}
	h, _, _ := newTestHub(t, s)
	h.SendAlert(testAlert("web is down"))
	h.Flush(context.Background())
	if s.count() != 1 {
		t.Fatalf("want one post, got %d", s.count())
	}
	p := parseBody(t, s.bodies[0])
	if p.AppID != "apps_platform" || p.Channel != "status" || p.Display.Title != "platform-status" || p.To != nil {
		t.Fatalf("wrong envelope: %s", s.bodies[0])
	}
	if p.Display.Body != alertPrefix+"web is down" {
		t.Fatalf("body %q", p.Display.Body)
	}
	if s.cfgs[0].Key != testKey || s.cfgs[0].ClientID != testClientID {
		t.Fatal("the post must carry the key-file credentials")
	}
}

func TestHubMaskPrefixAndCut(t *testing.T) {
	s := &stub{}
	h, _, _ := newTestHub(t, s)
	leak := strings.Join([]string{testKey, testSecret, testClientID, testBase, testHost}, " ")
	h.SendAlert(testAlert("leak " + leak + " " + strings.Repeat("x", 5000)))
	h.SendAlert(Alert{Rule: "app", Key: "web", Message: "no prefix yet", At: t0})
	h.SendAlert(testAlert("ctl \x1b[31m red \x00 bell\a\nsecond line"))
	h.SendAlert(testAlert("bad utf8 \xff\xfe end"))
	h.SendAlert(testAlert(strings.Repeat("é", 3000)))
	h.Flush(context.Background())
	if s.count() != 5 {
		t.Fatalf("want 5 posts, got %d", s.count())
	}
	b := make([]string, 5)
	for i := range b {
		b[i] = parseBody(t, s.bodies[i]).Display.Body
		if len(b[i]) > MaxBody || !utf8.ValidString(b[i]) {
			t.Fatalf("body %d: %d bytes valid=%t", i, len(b[i]), utf8.ValidString(b[i]))
		}
		if !strings.HasPrefix(b[i], alertPrefix) {
			t.Fatalf("body %d lacks the prefix: %.40q", i, b[i])
		}
	}
	for _, v := range []string{testKey, testSecret, testClientID, testBase, testHost} {
		if strings.Contains(b[0], v) {
			t.Fatalf("a secret reached the body: %q", v)
		}
	}
	if !strings.Contains(b[0], "***") {
		t.Fatal("masking must leave ***")
	}
	if b[1] != alertPrefix+"no prefix yet" {
		t.Fatalf("a missing prefix is added once: %q", b[1])
	}
	if strings.ContainsAny(b[2], "\x1b\x00\a") || !strings.Contains(b[2], "\nsecond line") {
		t.Fatalf("control characters go, LF stays: %q", b[2])
	}
	if !strings.Contains(b[3], "?") || strings.Contains(b[3], "\xff") {
		t.Fatalf("invalid UTF-8 becomes ?: %q", b[3])
	}
	// the multibyte body is cut at a rune boundary, within the limit, prefix included
	if len(b[4]) > MaxBody || len(b[4]) < MaxBody-3 {
		t.Fatalf("the long multibyte body must be cut to just under %d bytes, got %d", MaxBody, len(b[4]))
	}
}

func TestHubFailedPostDoesNotStopNext(t *testing.T) {
	s := &stub{errs: []error{errors.New("boom " + testBase), errors.New("boom " + testBase), errors.New("boom " + testBase), errors.New("boom " + testBase)}}
	h, l, _ := newTestHub(t, s)
	h.SendAlert(testAlert("one"))
	h.SendAlert(testAlert("two"))
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { h.Run(ctx); close(done) }()
	deadline := time.Now().Add(5 * time.Second)
	for s.count() < 5 { // 4 attempts for the first alert (3 retries), then the second is attempted
		if time.Now().After(deadline) {
			t.Fatalf("the second alert must be attempted after the first one failed; calls=%d", s.count())
		}
		time.Sleep(5 * time.Millisecond)
	}
	cancel()
	<-done
	got := l.String()
	if !strings.Contains(got, "retries_exhausted") || strings.Contains(got, testBase) || strings.Contains(got, testHost) {
		t.Fatalf("the failure must be logged with the base URL masked: %q", got)
	}
}

func TestHubPanicInPostDoesNotStopDelivery(t *testing.T) {
	var mu sync.Mutex
	calls := 0
	l := &syncLog{}
	h := NewHubWithPost(l.logf, writeKeys(t), func(context.Context, HubConfig, []byte) (HubReply, error) {
		mu.Lock()
		calls++
		n := calls
		mu.Unlock()
		if n == 1 {
			panic("post exploded " + testKey)
		}
		return HubReply{Status: 202}, nil
	})
	h.SendAlert(testAlert("one"))
	h.SendAlert(testAlert("two"))
	h.Flush(context.Background())
	if calls != 2 {
		t.Fatalf("a panic in one post must not stop the next delivery: calls=%d", calls)
	}
	if strings.Contains(l.String(), testKey) || !strings.Contains(l.String(), "post_panicked") {
		t.Fatalf("the panic is logged with the key masked: %q", l.String())
	}
}

func TestHubFlushDeliversQueuedAtShutdown(t *testing.T) {
	s := &stub{}
	h, l, _ := newTestHub(t, s)
	h.SendAlert(testAlert("one"))
	h.SendAlert(testAlert("two"))
	h.Flush(context.Background())
	if s.count() != 2 || len(h.out) != 0 {
		t.Fatalf("flush must deliver everything queued: calls=%d left=%d", s.count(), len(h.out))
	}
	h.SendAlert(testAlert("three"))
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	h.Flush(ctx) // an expired flush budget drops (and logs the count) rather than blocking
	if s.count() != 2 || len(h.out) != 0 || !strings.Contains(l.String(), "dropped at shutdown count=1") {
		t.Fatalf("an expired flush must drop without posting and log the count: calls=%d log=%q", s.count(), l.String())
	}
}

func TestHubFlushWithDownHubStopsWhenContextExpires(t *testing.T) {
	s := &stub{replies: []HubReply{{Status: 503}}}
	h, l, fw := newTestHub(t, s)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	fw.onWait = cancel // the flush budget ends during the first backoff wait
	for i := 0; i < 3; i++ {
		h.SendAlert(Alert{Rule: "app", Key: fmt.Sprintf("a%d", i), Message: "down", At: t0})
	}
	done := make(chan struct{})
	go func() { h.Flush(ctx); close(done) }()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("flush must return once its context expires, not keep retrying")
	}
	if s.count() != 1 {
		t.Fatalf("only the first attempt happens before the budget ends, got %d", s.count())
	}
	if lg := l.String(); !strings.Contains(lg, "reason=shutdown") || !strings.Contains(lg, "dropped at shutdown count=2") {
		t.Fatalf("the interrupted and the unsent alerts are logged as dropped: %q", lg)
	}
}

func TestHubDoesNotFollowRedirects(t *testing.T) {
	var target atomic.Int32
	dest := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { target.Add(1) }))
	defer dest.Close()
	src := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, dest.URL, http.StatusTemporaryRedirect)
	}))
	defer src.Close()
	dir := t.TempDir()
	writeKeyFiles(t, dir, testKey, src.URL)
	l := &syncLog{}
	h := NewHub(l.logf, dir, src.Client())
	h.SendAlert(testAlert("x"))
	h.Flush(context.Background())
	if target.Load() != 0 {
		t.Fatal("the redirect target must never be contacted")
	}
	if !strings.Contains(l.String(), "access rejected status=307") {
		t.Fatalf("a redirect is an access rejection with no retry: %q", l.String())
	}
}

func TestHubHTTPPostSendsCredentials(t *testing.T) {
	var mu sync.Mutex
	var got http.Header
	var path, body string
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		mu.Lock()
		defer mu.Unlock()
		got = r.Header.Clone()
		path = r.URL.Path
		body = string(b)
		w.WriteHeader(http.StatusAccepted)
		_, _ = w.Write([]byte(`{"status":"accepted"}`))
	}))
	defer srv.Close()
	dir := t.TempDir()
	writeKeyFiles(t, dir, testKey, srv.URL+"/")
	h := NewHub(nil, dir, srv.Client())
	h.SendAlert(testAlert("x"))
	h.Flush(context.Background())
	mu.Lock()
	defer mu.Unlock()
	if path != "/v1/messages" || got.Get("Authorization") != "Bearer "+testKey || got.Get("CF-Access-Client-Id") != testClientID || got.Get("CF-Access-Client-Secret") != testSecret {
		t.Fatalf("wrong request: path=%q headers=%v", path, got)
	}
	if !strings.Contains(body, `"channel":"status"`) {
		t.Fatalf("body %q", body)
	}
}

func TestHubPostTimeoutIsBounded(t *testing.T) {
	var mu sync.Mutex
	calls := 0
	l := &syncLog{}
	h := NewHubWithPost(l.logf, writeKeys(t), func(ctx context.Context, _ HubConfig, _ []byte) (HubReply, error) {
		mu.Lock()
		calls++
		mu.Unlock()
		<-ctx.Done() // a hung hub: only the post timeout ends it
		return HubReply{}, errors.New("hung " + testBase)
	})
	fw := newFakeWaits()
	h.after = fw.after
	for i := 0; i < 8; i++ {
		fw.timeout <- time.Time{} // every attempt times out at once
	}
	h.SendAlert(testAlert("x"))
	done := make(chan struct{})
	go func() { h.Flush(context.Background()); close(done) }()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("a hung post must be cut by the post timeout")
	}
	if calls != 4 || !strings.Contains(l.String(), "retries_exhausted") {
		t.Fatalf("a timed-out post is retried then dropped: calls=%d log=%q", calls, l.String())
	}
}

func TestHubQueueDropsAreLogged(t *testing.T) {
	l := &syncLog{}
	h := NewHubWithPost(l.logf, t.TempDir(), nil)
	for i := 0; i < queueLen+3; i++ {
		h.SendAlert(testAlert("m"))
	}
	if n := len(h.out); n != queueLen {
		t.Fatalf("queue holds %d, want %d", n, queueLen)
	}
	if !strings.Contains(l.String(), "queue_full") {
		t.Fatalf("a drop must be logged, got %q", l.String())
	}
}

func TestHubClassification(t *testing.T) {
	type row struct {
		name    string
		replies []HubReply
		calls   int
		waits   []time.Duration
		log     string
	}
	s5, s30 := 5*time.Second, 30*time.Second
	rows := []row{
		{"accepted", []HubReply{{Status: 202}}, 1, nil, "rc=ok"},
		{"unrouted logged once, no retry", []HubReply{{Status: 202, Body: []byte(`{"status":"unrouted"}`)}}, 1, nil, "unrouted status=202"},
		{"5xx retried to the limit", []HubReply{{Status: 503}}, 4, []time.Duration{s5, s30, s30}, "retries_exhausted=3"},
		{"5xx then ok keeps going", []HubReply{{Status: 500}, {Status: 202}}, 2, []time.Duration{s5}, "rc=ok"},
		{"408 is retried", []HubReply{{Status: 408}, {Status: 202}}, 2, []time.Duration{s5}, "status=408"},
		{"429 without Retry-After drops", []HubReply{{Status: 429}}, 1, nil, "rate limited"},
		{"429 with Retry-After waits it", []HubReply{{Status: 429, RetryAfter: "2"}, {Status: 202}}, 2, []time.Duration{2 * time.Second}, "status=429"},
		{"429 with a far-too-large Retry-After is clamped", []HubReply{{Status: 429, RetryAfter: "999999"}, {Status: 202}}, 2, []time.Duration{s5}, "status=429"},
		{"429 with an unreadable Retry-After waits the backoff", []HubReply{{Status: 429, RetryAfter: "soon"}, {Status: 202}}, 2, []time.Duration{s5}, "status=429"},
		{"3xx drops", []HubReply{{Status: 302}}, 1, nil, "access rejected"},
		{"4xx drops", []HubReply{{Status: 400}}, 1, nil, "rejected status=400"},
		{"401 twice drops", []HubReply{{Status: 401}}, 2, nil, "key rejected"},
	}
	for _, r := range rows {
		t.Run(r.name, func(t *testing.T) {
			s := &stub{replies: r.replies}
			h, l, fw := newTestHub(t, s)
			h.SendAlert(testAlert("x"))
			h.Flush(context.Background())
			if s.count() != r.calls {
				t.Fatalf("calls=%d want %d; log=%q", s.count(), r.calls, l.String())
			}
			got := fw.recorded()
			if len(got) != len(r.waits) {
				t.Fatalf("waits %v want %v", got, r.waits)
			}
			for i := range got {
				if got[i] != r.waits[i] {
					t.Fatalf("waits %v want %v", got, r.waits)
				}
			}
			if !strings.Contains(l.String(), r.log) {
				t.Fatalf("log lacks %q: %q", r.log, l.String())
			}
			first := parseBody(t, s.bodies[0]).Idem
			for _, b := range s.bodies {
				if parseBody(t, b).Idem != first {
					t.Fatal("a retry must reuse the idempotency key")
				}
			}
		})
	}
}

func TestHubRereadsKeyAfter401(t *testing.T) {
	dir := writeKeys(t)
	var keys []string
	l := &syncLog{}
	h := NewHubWithPost(l.logf, dir, func(_ context.Context, cfg HubConfig, _ []byte) (HubReply, error) {
		keys = append(keys, cfg.Key)
		if len(keys) == 1 {
			writeKeyFiles(t, dir, "dak_rotated_key_value", testBase) // the exchange ran meanwhile
			return HubReply{Status: 401}, nil
		}
		return HubReply{Status: 202}, nil
	})
	h.SendAlert(testAlert("x"))
	h.Flush(context.Background())
	if len(keys) != 2 || keys[1] != "dak_rotated_key_value" {
		t.Fatalf("a 401 re-reads the key files once: %v", keys)
	}
}

func TestHubSanitizeEmptyBodyGetsPlaceholder(t *testing.T) {
	if got := sanitize("\x00 \t ", nil); got != "(no text)" {
		t.Fatalf("an empty cleaned body must become a placeholder, got %q", got)
	}
	if got := sanitize(testKey, []string{testKey}); got != "***" {
		t.Fatalf("a fully masked body is not empty, got %q", got)
	}
}

func TestHubKeyFilesDeletedAfter401SendsNothingMore(t *testing.T) {
	dir := writeKeys(t)
	calls := 0
	l := &syncLog{}
	h := NewHubWithPost(l.logf, dir, func(_ context.Context, _ HubConfig, _ []byte) (HubReply, error) {
		calls++
		if err := os.Remove(filepath.Join(dir, keyFile)); err != nil {
			t.Error(err)
		}
		return HubReply{Status: 401}, nil
	})
	h.SendAlert(testAlert("x"))
	h.Flush(context.Background())
	if calls != 1 || !strings.Contains(l.String(), "no key") {
		t.Fatalf("a 401 followed by a missing key file must stop: calls=%d log=%q", calls, l.String())
	}
}

func TestHubNoKeySendsNothing(t *testing.T) {
	s := &stub{}
	l := &syncLog{}
	h := NewHubWithPost(l.logf, t.TempDir(), s.post) // an empty key directory
	h.SendAlert(testAlert("x"))
	h.Flush(context.Background())
	if s.count() != 0 || !strings.Contains(l.String(), "no key") {
		t.Fatalf("no key: nothing is posted and it is logged: calls=%d log=%q", s.count(), l.String())
	}
	if _, err := LoadHubConfig(filepath.Join(t.TempDir(), "absent")); !errors.Is(err, ErrUnconfigured) {
		t.Fatalf("a missing directory is ErrUnconfigured, got %v", err)
	}
	bad := t.TempDir()
	for _, base := range []string{"ftp://nope.example.invalid", "http://hub.example.invalid", "https://"} {
		writeKeyFiles(t, bad, testKey, base)
		if _, err := LoadHubConfig(bad); !errors.Is(err, ErrUnconfigured) {
			t.Fatalf("base URL %q must be ErrUnconfigured, got %v", base, err)
		}
	}
}

func TestHubIdempotencyKeySanitised(t *testing.T) {
	long := strings.Repeat("ü ", 200)
	k := idemKey(Alert{Rule: "app rule", Key: long, At: t0})
	if len(k) > 200 || k == "" {
		t.Fatalf("key length %d", len(k))
	}
	for _, c := range []byte(k) {
		ok := c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || strings.IndexByte("._:-", c) >= 0
		if !ok {
			t.Fatalf("key has a byte outside [A-Za-z0-9._:-]: %q", k)
		}
	}
	if !strings.HasSuffix(k, ":alert:"+fmt.Sprint(t0.Unix())) {
		t.Fatalf("the tail (kind and state-change time) must survive the cut: %q", k)
	}
	if got := idemKey(Alert{Rule: "app", Key: "web", Recovery: true, At: t0}); got != "status:app:web:recovery:"+fmt.Sprint(t0.Unix()) {
		t.Fatalf("key %q", got)
	}
	if idemKey(Alert{Rule: "app", Key: "web", At: t0}) == idemKey(Alert{Rule: "app", Key: "web", At: t0.Add(30 * time.Second)}) {
		t.Fatal("two state changes must get distinct keys")
	}
	if idemKey(Alert{Rule: "app", Key: "web", At: t0}) == idemKey(Alert{Rule: "app", Key: "web", Recovery: true, At: t0}) {
		t.Fatal("an alert and its recovery must get distinct keys")
	}
}

func TestHubKeyUsesStateChangeTimeNotSendTime(t *testing.T) {
	s := &stub{}
	h, _, _ := newTestHub(t, s)
	h.SendAlert(Alert{Rule: "app", Key: "web", Message: "down", At: t0})
	// the key is built once at queue time from At (t0 is far in the past, so a send-time key could never match)
	items := drainItems(h)
	if len(items) != 1 || items[0].idem != "status:app:web:alert:"+fmt.Sprint(t0.Unix()) {
		t.Fatalf("the key must carry the tick's now, got %+v", items)
	}
}

func TestHubZeroAlertTimeFallsBackToNow(t *testing.T) {
	s := &stub{}
	h, _, _ := newTestHub(t, s)
	before := time.Now().Unix()
	h.SendAlert(Alert{Rule: "app", Key: "web", Message: "down"})
	items := drainItems(h)
	if len(items) != 1 {
		t.Fatalf("want one queued alert, got %d", len(items))
	}
	k := items[0].idem
	var ts int64
	if _, err := fmt.Sscanf(k[strings.LastIndex(k, ":")+1:], "%d", &ts); err != nil || ts < before || ts > time.Now().Unix() {
		t.Fatalf("a zero At must key on the current time, got %q", k)
	}
}

func TestHubLogsNeverCarryCredentials(t *testing.T) {
	echo := errors.New("Post " + testBase + "/v1/messages: dial " + testHost + " key " + testKey + " secret " + testSecret)
	cases := map[string]*stub{
		"transport error": {errs: []error{echo, echo, echo, echo}},
		"5xx":             {replies: []HubReply{{Status: 503}}},
		"401":             {replies: []HubReply{{Status: 401}}},
		"429":             {replies: []HubReply{{Status: 429}}},
		"3xx":             {replies: []HubReply{{Status: 307}}},
		"unrouted":        {replies: []HubReply{{Status: 202, Body: []byte(`{"status":"unrouted"}`)}}},
	}
	for name, s := range cases {
		t.Run(name, func(t *testing.T) {
			h, l, _ := newTestHub(t, s)
			h.SendAlert(testAlert("x " + testKey))
			h.Flush(context.Background())
			for _, v := range []string{testKey, testSecret, testClientID, testBase, testHost} {
				if strings.Contains(l.String(), v) {
					t.Fatalf("the log carries %q: %q", v, l.String())
				}
			}
		})
	}
}
