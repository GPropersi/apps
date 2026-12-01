package notify

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/gpropersi/apps/platform/jobs/internal/clock"
	"github.com/gpropersi/apps/platform/jobs/internal/logx"
)

// Placeholder credentials; none is a real value.
const (
	tKey    = "dak_TESTKEYtestkeytestkeytestkeytestkeytestkey00"
	tID     = "test-access-client-id.access"
	tSecret = "test-access-client-secret-0123456789"
	tBase   = "https://hub.example.invalid"
)

type syncBuf struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *syncBuf) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}

func (s *syncBuf) String() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.String()
}

func keyDir(t *testing.T, base string) string {
	t.Helper()
	d := t.TempDir()
	writeKeys(t, d, tKey, base)
	return d
}

func writeKeys(t *testing.T, d, key, base string) {
	t.Helper()
	for name, v := range map[string]string{keyFile: key, clientIDFile: tID, secretFile: tSecret, baseURLFile: base} {
		if err := os.WriteFile(filepath.Join(d, name), []byte(v+"\n"), 0o640); err != nil {
			t.Fatal(err)
		}
	}
}

// call is one recorded post.
type call struct {
	at   time.Time
	cfg  Config
	body []byte
}

// script answers each post in order (the last answer repeats) and records every call.
type script struct {
	mu      sync.Mutex
	clk     clock.Clock
	replies []func(ctx context.Context) (Reply, error)
	calls   []call
}

func (s *script) post(ctx context.Context, cfg Config, body []byte) (Reply, error) {
	s.mu.Lock()
	i := len(s.calls)
	s.calls = append(s.calls, call{at: s.clk.Now(), cfg: cfg, body: body})
	if i >= len(s.replies) {
		i = len(s.replies) - 1
	}
	f := s.replies[i]
	s.mu.Unlock()
	return f(ctx)
}

func (s *script) n() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.calls)
}

func status(code int) func(context.Context) (Reply, error) {
	return func(context.Context) (Reply, error) { return Reply{Status: code}, nil }
}

type rig struct {
	clk  *clock.Fake
	logs *syncBuf
	h    *Hub
	s    *script
	dir  string
}

func newRig(t *testing.T, replies ...func(context.Context) (Reply, error)) *rig {
	t.Helper()
	clk := clock.NewFake(time.Date(2026, 1, 1, 12, 0, 0, 0, time.UTC))
	logs := &syncBuf{}
	s := &script{clk: clk, replies: replies}
	dir := keyDir(t, tBase)
	return &rig{clk: clk, logs: logs, s: s, dir: dir, h: NewHubWithPost(clk, logx.New(logs, clk), dir, s.post)}
}

// driveTick is the real sleep per fake second; driveSlack is how many fake seconds the delivering goroutine may
// be descheduled before a timing assertion fails (8 s at 10 ms per step is 80 ms of real scheduling delay).
const (
	driveTick  = 10 * time.Millisecond
	driveSlack = 8 * time.Second
)

// drive delivers it, advancing the fake clock one second at a time until deliver returns.
func (r *rig) drive(t *testing.T, it item) {
	t.Helper()
	done := make(chan struct{})
	go func() { r.h.deliver(context.Background(), it); close(done) }()
	limit := time.After(60 * time.Second)
	for {
		select {
		case <-done:
			return
		case <-limit:
			t.Fatal("deliver did not finish")
		default:
			r.clk.Advance(time.Second)
			time.Sleep(driveTick)
		}
	}
}

func (r *rig) item() item { return item{text: "boom", idem: "jobs:a:j:r:1:1"} }

func drain(h *Hub) []item {
	var out []item
	for {
		select {
		case m := <-h.out:
			out = append(out, m)
		default:
			return out
		}
	}
}

func TestNotifierCollapse(t *testing.T) {
	r := newRig(t, status(202))
	h := r.h
	h.Alert("a", "j", "dead_lettered", "first")
	for i := 0; i < 3; i++ {
		r.clk.Advance(time.Minute)
		h.Alert("a", "j", "dead_lettered", "again")
	}
	got := drain(h)
	if len(got) != 1 || got[0].text != "first" {
		t.Fatalf("within 15 minutes want exactly the first alert, got %v", got)
	}
	h.Alert("a", "j", "failed", "other result") // another (app, job, result) is not collapsed
	h.Alert("b", "j", "dead_lettered", "other app")
	if got := drain(h); len(got) != 2 {
		t.Fatalf("distinct keys must each send, got %v", got)
	}
	r.clk.Advance(15 * time.Minute)
	h.Alert("a", "j", "dead_lettered", "later")
	got = drain(h)
	if len(got) != 1 || !strings.Contains(got[0].text, "(3 more since 12:00Z)") {
		t.Fatalf("after the window want the N more since count, got %v", got)
	}
}

func TestNotifyStateAlertsAreNotCollapsed(t *testing.T) {
	r := newRig(t, status(202))
	for i := 0; i < 3; i++ { // a flap: down, ok, down within 15 minutes
		r.h.Notify("redis down")
		r.clk.Advance(time.Minute)
		r.h.Notify("redis ok")
		r.clk.Advance(time.Minute)
	}
	got := drain(r.h)
	if len(got) != 6 {
		t.Fatalf("every state alert must be sent, queued %d of 6", len(got))
	}
	seen := map[string]bool{}
	for _, it := range got {
		if !strings.HasPrefix(it.idem, "jobs:state:") || seen[it.idem] {
			t.Fatalf("state idempotency keys must be jobs:state:... and distinct, got %q", it.idem)
		}
		seen[it.idem] = true
	}
}

func TestNotifierMaskAndCut(t *testing.T) {
	r := newRig(t, status(202))
	text := "leak " + tKey + " " + tID + " " + tSecret + " " + tBase + " hub.example.invalid " +
		"esc\x1b[31m bad\xff\xfe line1\nline2 tab\t" + strings.Repeat("é", 3000)
	r.drive(t, item{text: text, idem: "k"})
	var p struct {
		Display struct{ Title, Body string } `json:"display"`
	}
	if err := json.Unmarshal(r.s.calls[0].body, &p); err != nil {
		t.Fatal(err)
	}
	b := p.Display.Body
	for _, v := range []string{tKey, tID, tSecret, tBase, "hub.example.invalid"} {
		if strings.Contains(b, v) {
			t.Fatalf("body leaks %q", v)
		}
	}
	if !strings.Contains(b, "***") || !strings.Contains(b, "?") || !strings.Contains(b, "line1\nline2") {
		t.Fatalf("want *** masks, ? for invalid UTF-8 and LF kept, got %.120q", b)
	}
	for _, c := range b {
		if c != '\n' && c < 0x20 || c == 0x7f {
			t.Fatalf("control character %U in body", c)
		}
	}
	if len(b) > MaxBody || !utf8.ValidString(b) {
		t.Fatalf("body is %d bytes (max %d) valid=%v", len(b), MaxBody, utf8.ValidString(b))
	}
	if len(b) < MaxBody-3 {
		t.Fatalf("a long text must be cut at the byte limit, got %d bytes", len(b))
	}
}

func TestStubErrorEchoingBaseURLIsMasked(t *testing.T) {
	r := newRig(t, func(context.Context) (Reply, error) {
		return Reply{}, errors.New("dial " + tBase + "/v1/messages host=hub.example.invalid key=" + tKey)
	})
	r.drive(t, r.item())
	l := r.logs.String()
	for _, v := range []string{tKey, tID, tSecret, tBase, "hub.example.invalid"} {
		if strings.Contains(l, v) {
			t.Fatalf("log leaks %q: %s", v, l)
		}
	}
	if !strings.Contains(l, "post_failed") {
		t.Fatalf("the failure must be logged, got %s", l)
	}
}

func TestRequestBodyAndHeaders(t *testing.T) {
	var gotHdr http.Header
	var gotBody []byte
	var gotPath, gotMethod string
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		gotHdr, gotPath, gotMethod = req.Header.Clone(), req.URL.Path, req.Method
		gotBody, _ = io.ReadAll(req.Body)
		w.WriteHeader(http.StatusAccepted)
		_, _ = w.Write([]byte(`{"message":{"status":"queued"}}`))
	}))
	defer srv.Close()
	clk := clock.NewFake(time.Date(2026, 1, 1, 12, 0, 0, 0, time.UTC))
	h := NewHub(clk, nil, keyDir(t, srv.URL), srv.Client())
	h.Alert("app one", "job", "failed", "it broke")
	h.deliver(context.Background(), <-h.out)
	if gotMethod != http.MethodPost || gotPath != "/v1/messages" {
		t.Fatalf("want POST /v1/messages, got %s %s", gotMethod, gotPath)
	}
	for k, want := range map[string]string{
		"Authorization": "Bearer " + tKey, "Cf-Access-Client-Id": tID, "Cf-Access-Client-Secret": tSecret,
		"Content-Type": "application/json",
	} {
		if gotHdr.Get(k) != want {
			t.Fatalf("header %s = %q, want %q", k, gotHdr.Get(k), want)
		}
	}
	var p map[string]any
	if err := json.Unmarshal(gotBody, &p); err != nil {
		t.Fatal(err)
	}
	disp, _ := p["display"].(map[string]any)
	pl, _ := p["payload"].(map[string]any)
	if p["app_id"] != "apps_platform" || p["channel"] != "jobs" || disp["title"] != "platform-jobs" ||
		disp["body"] != "it broke" || pl == nil || len(pl) != 0 || len(p) != 5 {
		t.Fatalf("unexpected body %s", gotBody)
	}
	if _, has := p["to"]; has {
		t.Fatal("a platform send carries no to:")
	}
	want := "jobs:app_one:job:failed:" + strconv.FormatInt(clk.Now().Unix(), 10) + ":1"
	if p["idempotency_key"] != want {
		t.Fatalf("idempotency_key = %v, want %s", p["idempotency_key"], want)
	}
}

func TestNoRedirectsFollowed(t *testing.T) {
	var hit atomic.Int32
	other := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { hit.Add(1) }))
	defer other.Close()
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		http.Redirect(w, req, other.URL+"/login", http.StatusFound)
	}))
	defer srv.Close()
	clk := clock.NewFake(time.Now())
	logs := &syncBuf{}
	h := NewHub(clk, logx.New(logs, clk), keyDir(t, srv.URL), srv.Client()) // a client that would follow
	h.Notify("x")
	h.deliver(context.Background(), <-h.out)
	if hit.Load() != 0 {
		t.Fatal("the redirect target was contacted")
	}
	if l := logs.String(); !strings.Contains(l, "access rejected") || strings.Contains(l, srv.URL) || strings.Contains(l, other.URL) {
		t.Fatalf("want one access rejected line with no URL, got %s", l)
	}
}

func TestRetryThenDropOn503(t *testing.T) {
	r := newRig(t, status(503))
	r.drive(t, r.item())
	if r.s.n() != 4 {
		t.Fatalf("want 1 try and 3 retries, got %d calls", r.s.n())
	}
	for i, want := range []time.Duration{5 * time.Second, 30 * time.Second, 30 * time.Second} {
		d := r.s.calls[i+1].at.Sub(r.s.calls[i].at)
		if d < want || d > want+driveSlack {
			t.Fatalf("retry %d came after %s, want about %s", i+1, d, want)
		}
	}
	first := string(r.s.calls[0].body)
	for _, c := range r.s.calls {
		if string(c.body) != first {
			t.Fatal("a retry must reuse the same body and idempotency key")
		}
	}
	if !strings.Contains(r.logs.String(), "retries_exhausted") {
		t.Fatalf("the drop must be logged, got %s", r.logs.String())
	}
}

func TestPerSendTimeoutOnFakeClock(t *testing.T) {
	var canceledAt time.Time
	var clk clock.Clock
	r := newRig(t, func(ctx context.Context) (Reply, error) {
		<-ctx.Done()
		canceledAt = clk.Now()
		return Reply{}, ctx.Err()
	}, status(202))
	clk = r.clk
	start := r.clk.Now()
	r.drive(t, r.item())
	if d := canceledAt.Sub(start); d < PostTimeout || d > PostTimeout+driveSlack {
		t.Fatalf("the first post was canceled after %s, want about %s", d, PostTimeout)
	}
	if r.s.n() != 2 {
		t.Fatalf("a timeout retries once more then succeeds, got %d calls", r.s.n())
	}
}

func TestNoRetryOn422And409(t *testing.T) {
	for _, code := range []int{422, 409} {
		r := newRig(t, status(code))
		r.drive(t, r.item())
		if r.s.n() != 1 {
			t.Fatalf("%d must not retry, got %d calls", code, r.s.n())
		}
	}
}

func TestStatusClassification(t *testing.T) {
	cases := []struct {
		name  string
		reply Reply
		calls int // total calls when every answer repeats
	}{
		{"408 retries", Reply{Status: 408}, 4},
		{"500 retries", Reply{Status: 500}, 4},
		{"502 retries", Reply{Status: 502}, 4},
		{"429 with Retry-After retries", Reply{Status: 429, RetryAfter: "2"}, 4},
		{"429 unreadable Retry-After retries", Reply{Status: 429, RetryAfter: "soon"}, 4},
		{"429 without Retry-After drops", Reply{Status: 429}, 1},
		{"301 drops", Reply{Status: 301}, 1},
		{"302 drops", Reply{Status: 302}, 1},
		{"400 drops", Reply{Status: 400}, 1},
		{"403 drops", Reply{Status: 403}, 1},
		{"404 drops", Reply{Status: 404}, 1},
		{"413 drops", Reply{Status: 413}, 1},
		{"422 drops", Reply{Status: 422}, 1},
		{"202 done", Reply{Status: 202}, 1},
	}
	for _, c := range cases {
		reply := c.reply
		r := newRig(t, func(context.Context) (Reply, error) { return reply, nil })
		r.drive(t, r.item())
		if r.s.n() != c.calls {
			t.Errorf("%s: got %d calls, want %d", c.name, r.s.n(), c.calls)
		}
		if reply.Status/100 == 3 && !strings.Contains(r.logs.String(), "access rejected") {
			t.Errorf("%s: want the access rejected log line, got %s", c.name, r.logs.String())
		}
	}
}

func TestRetryAfterIsClampedToBackoffBudget(t *testing.T) {
	r := newRig(t, func(context.Context) (Reply, error) { return Reply{Status: 429, RetryAfter: "3600"}, nil })
	r.drive(t, r.item())
	if r.s.n() != 4 {
		t.Fatalf("want 4 calls, got %d", r.s.n())
	}
	for i, want := range []time.Duration{5 * time.Second, 30 * time.Second, 30 * time.Second} {
		d := r.s.calls[i+1].at.Sub(r.s.calls[i].at)
		if d < want || d > want+driveSlack {
			t.Fatalf("a 3600s Retry-After waited %s before retry %d, want the clamped %s", d, i+1, want)
		}
	}
}

func TestRetryAfterSmallerThanBackoffIsHonoured(t *testing.T) {
	r := newRig(t, func(context.Context) (Reply, error) { return Reply{Status: 429, RetryAfter: "1"}, nil })
	r.drive(t, r.item())
	if d := r.s.calls[1].at.Sub(r.s.calls[0].at); d > driveSlack {
		t.Fatalf("a 1s Retry-After waited %s", d)
	}
}

func TestUnauthorizedRereadsKeyOnce(t *testing.T) {
	r := newRig(t, status(401), status(202))
	// Rotate the key while the first answer is 401: the second request must carry the new one.
	r.s.replies[0] = func(context.Context) (Reply, error) {
		writeKeys(t, r.dir, tKey+"-rotated", tBase)
		return Reply{Status: 401}, nil
	}
	r.drive(t, r.item())
	if r.s.n() != 2 || r.s.calls[1].cfg.Key != tKey+"-rotated" {
		t.Fatalf("want a second call with the re-read key, got %d calls", r.s.n())
	}
	r2 := newRig(t, status(401))
	r2.drive(t, r2.item())
	if r2.s.n() != 2 {
		t.Fatalf("a persistent 401 must stop after one re-read, got %d calls", r2.s.n())
	}
}

func TestSanitizeEmptyBodyGetsPlaceholder(t *testing.T) {
	if got := sanitize("\x00 \t ", nil); got != "(no text)" {
		t.Fatalf("an empty cleaned body must become a placeholder, got %q", got)
	}
	if got := sanitize(tKey, []string{tKey}); got != "***" {
		t.Fatalf("a fully masked body is not empty, got %q", got)
	}
}

func TestUnauthorizedThenKeyFilesDeletedSendsNothingMore(t *testing.T) {
	r := newRig(t, status(401))
	r.s.replies[0] = func(context.Context) (Reply, error) {
		if err := os.Remove(filepath.Join(r.dir, keyFile)); err != nil {
			t.Error(err)
		}
		return Reply{Status: 401}, nil
	}
	r.drive(t, r.item())
	if r.s.n() != 1 || strings.Count(r.logs.String(), "no key") != 1 {
		t.Fatalf("want 1 call and one 'no key' line, got %d calls: %s", r.s.n(), r.logs.String())
	}
}

func TestShutdownDuringRetryWaitStopsPromptly(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	r := newRig(t, func(context.Context) (Reply, error) {
		cancel() // shutdown arrives while the hub is answering 503
		return Reply{Status: 503}, nil
	})
	done := make(chan struct{})
	go func() { r.h.deliver(ctx, r.item()); close(done) }()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("deliver must return promptly once the context ends during a backoff wait")
	}
	if r.s.n() != 1 || !strings.Contains(r.logs.String(), "reason=shutdown") {
		t.Fatalf("want 1 call and reason=shutdown, got %d calls: %s", r.s.n(), r.logs.String())
	}
}

func TestMissingKeyFilesSendNothing(t *testing.T) {
	for _, name := range []string{keyFile, clientIDFile, secretFile, baseURLFile} {
		r := newRig(t, status(202))
		if err := os.Remove(filepath.Join(r.dir, name)); err != nil {
			t.Fatal(err)
		}
		r.h.Notify("x")
		r.h.deliver(context.Background(), <-r.h.out)
		if r.s.n() != 0 {
			t.Fatalf("%s missing: a request was made", name)
		}
		if n := strings.Count(r.logs.String(), "no key"); n != 1 {
			t.Fatalf("%s missing: want one 'no key' line, got %d", name, n)
		}
	}
	r := newRig(t, status(202))
	if err := os.WriteFile(filepath.Join(r.dir, keyFile), nil, 0o640); err != nil {
		t.Fatal(err)
	}
	r.h.deliver(context.Background(), r.item())
	if r.s.n() != 0 {
		t.Fatal("an empty key file must send nothing")
	}
	for _, base := range []string{"ftp://x.example.invalid", "http://hub.example.invalid", "hub.example.invalid", "https://"} {
		r := newRig(t, status(202))
		writeKeys(t, r.dir, tKey, base)
		r.h.deliver(context.Background(), r.item())
		if r.s.n() != 0 || strings.Count(r.logs.String(), "no key") != 1 {
			t.Fatalf("base URL %q must send nothing and log one 'no key' line, got %d calls: %s", base, r.s.n(), r.logs.String())
		}
	}
	h := NewHubWithPost(r.clk, nil, filepath.Join(r.dir, "absent"), r.s.post)
	h.deliver(context.Background(), r.item())
	if r.s.n() != 0 {
		t.Fatal("a missing key directory must send nothing")
	}
}

func TestUnroutedLoggedOnceNoRetry(t *testing.T) {
	r := newRig(t, func(context.Context) (Reply, error) {
		return Reply{Status: 202, Body: []byte(`{"message":{"status":"unrouted"}}`)}, nil
	})
	r.drive(t, r.item())
	if r.s.n() != 1 || strings.Count(r.logs.String(), "notify unrouted") != 1 {
		t.Fatalf("want one call and one unrouted line, got %d calls: %s", r.s.n(), r.logs.String())
	}
}

func TestQueueOverflowDroppedAndLogged(t *testing.T) {
	r := newRig(t, status(202))
	for i := 0; i < queueLen+5; i++ {
		r.h.Notify("x")
	}
	if got := len(r.h.out); got != queueLen {
		t.Fatalf("queue holds %d, want %d", got, queueLen)
	}
	if n := strings.Count(r.logs.String(), "queue_full"); n != 5 {
		t.Fatalf("want 5 dropped lines, got %d", n)
	}
}

func TestPanickingPostDoesNotStopDelivery(t *testing.T) {
	r := newRig(t, func(context.Context) (Reply, error) { panic("boom " + tKey) }, status(202))
	r.h.Alert("a", "j", "r1", "one")
	r.h.Alert("a", "j", "r2", "two")
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { r.h.Run(ctx); close(done) }()
	deadline := time.Now().Add(5 * time.Second)
	for r.s.n() < 2 {
		if time.Now().After(deadline) {
			t.Fatal("the second message must be attempted after the first post panicked")
		}
		time.Sleep(5 * time.Millisecond)
	}
	cancel()
	<-done
	if l := r.logs.String(); strings.Contains(l, tKey) || !strings.Contains(l, "post_panicked") {
		t.Fatalf("the panic must be logged without the key, got %s", l)
	}
}

func TestHubOutageNeverBlocksProducers(t *testing.T) {
	block := make(chan struct{})
	defer close(block)
	for name, reply := range map[string]func(context.Context) (Reply, error){
		"blocked": func(ctx context.Context) (Reply, error) { <-block; return Reply{}, errors.New("x") },
		"503":     status(503),
	} {
		r := newRig(t, reply)
		ctx, cancel := context.WithCancel(context.Background())
		go r.h.Run(ctx)
		start := time.Now()
		for i := 0; i < 500; i++ {
			r.h.Notify("x")
			r.h.Alert("a", strconv.Itoa(i), "failed", "y")
		}
		if d := time.Since(start); d > 2*time.Second {
			t.Fatalf("%s: producers took %s with the hub down", name, d)
		}
		cancel()
	}
}

func TestIdempotencyKeys(t *testing.T) {
	r := newRig(t, status(202))
	r.h.Alert("a", "j", "failed", "one")
	r.clk.Advance(20 * time.Minute)
	r.h.Alert("a", "j", "failed", "two")
	got := drain(r.h)
	if len(got) != 2 || got[0].idem == got[1].idem {
		t.Fatalf("two runs of the same alert need distinct keys, got %v", got)
	}
	// Same-second same-alert sends (collapse window passed in fake time of zero is impossible), so also check n.
	r.h.Notify("x")
	r.h.Notify("x")
	s := drain(r.h)
	if s[0].idem == s[1].idem {
		t.Fatal("state alerts in the same instant need distinct keys")
	}
	// A retry reuses the key.
	r2 := newRig(t, status(503))
	r2.drive(t, item{text: "x", idem: "jobs:a:j:failed:1:1"})
	for _, c := range r2.s.calls {
		if !strings.Contains(string(c.body), `"idempotency_key":"jobs:a:j:failed:1:1"`) {
			t.Fatalf("retry changed the key: %s", c.body)
		}
	}
	// Very long names still give distinct keys for runs 20 minutes apart (the tail is kept when cutting).
	r3 := newRig(t, status(202))
	r3.h.Alert(strings.Repeat("a", 300), strings.Repeat("j", 300), "failed", "one")
	r3.clk.Advance(20 * time.Minute)
	r3.h.Alert(strings.Repeat("a", 300), strings.Repeat("j", 300), "failed", "two")
	lk := drain(r3.h)
	if len(lk) != 2 || lk[0].idem == lk[1].idem || len(lk[0].idem) > 200 {
		t.Fatalf("long names must keep distinct keys <= 200 chars, got %v", lk)
	}
	// Hostile names stay inside the hub's rule.
	ok := regexp.MustCompile(`^[A-Za-z0-9._:-]{1,200}$`)
	r.h.Alert("my app é ü", "job with spaces\n\t", "résumé", "x")
	r.h.Alert(strings.Repeat("long", 100), strings.Repeat("é", 100), "r", "x")
	r.h.Notify("x")
	for _, it := range drain(r.h) {
		if !ok.MatchString(it.idem) {
			t.Fatalf("key %q is outside [A-Za-z0-9._:-]{1,200}", it.idem)
		}
	}
}

func TestLogsNeverCarrySecretsOnFailurePaths(t *testing.T) {
	boom := func(context.Context) (Reply, error) {
		return Reply{}, errors.New("Post " + tBase + "/v1/messages: bearer " + tKey + " " + tID + " " + tSecret)
	}
	cases := map[string]func(context.Context) (Reply, error){
		"503": status(503), "401": status(401), "3xx": status(302), "post error": boom,
		"panic": func(context.Context) (Reply, error) { panic(tKey + tSecret + tBase) },
	}
	for name, reply := range cases {
		r := newRig(t, reply)
		r.drive(t, r.item())
		l := r.logs.String()
		for _, v := range []string{tKey, tID, tSecret, tBase, "hub.example.invalid"} {
			if strings.Contains(l, v) {
				t.Errorf("%s: log leaks %q: %s", name, v, l)
			}
		}
		if l == "" {
			t.Errorf("%s: nothing was logged", name)
		}
	}
	r := newRig(t, status(202))
	_ = os.Remove(filepath.Join(r.dir, keyFile))
	r.h.deliver(context.Background(), r.item())
	if l := r.logs.String(); strings.Contains(l, tSecret) || strings.Contains(l, tBase) || l == "" {
		t.Errorf("missing key: bad log %q", l)
	}
}
