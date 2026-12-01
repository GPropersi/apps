// Package notify delivers the runner's alerts to the notifs hub (4irl-notifs delivery API) as the platform sender
// `apps_platform`, channel `jobs`. There is no webhook path and no fallback: a missing key sends nothing (logged), a hub
// outage retries a few times and then drops with a log line. Run-failure alerts for the same (app, job, result)
// collapse to one per 15 minutes with a "N more since" count; state-change alerts (Notify) are not collapsed; both go
// through one bounded queue (64) so a slow or dead hub never blocks the scheduler or the queue consumer.
//
// The hub client is written twice on purpose (platform/status mirrors it): the two Go modules cannot import each other.
package notify

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/gpropersi/apps/platform/jobs/internal/clock"
	"github.com/gpropersi/apps/platform/jobs/internal/logx"
)

const (
	// CollapseWindow is the shortest gap between two alerts for the same (app, job, result).
	CollapseWindow = 15 * time.Minute
	// PostTimeout bounds one hub request, measured on the injected clock.
	PostTimeout = 10 * time.Second
	// MaxBody is the longest display body sent, in bytes (the hub's display.body limit).
	MaxBody = 4000
	// Title is the display title of every message.
	Title = "platform-jobs"
	// AppID and Channel identify the sender to the hub.
	AppID   = "apps_platform"
	Channel = "jobs"

	// Key files inside the key directory (the platform-notifs-key helper writes exactly these four).
	keyFile      = "notifs-key"
	clientIDFile = "notifs-access-client-id"
	secretFile   = "notifs-access-client-secret"
	baseURLFile  = "notifs-base-url"

	maxKeyLen    = 200
	maxReplyBody = 1 << 20
	queueLen     = 64
	maxEntries   = 1024
	maxRetries   = 3
)

// backoffs are the waits before retry 1, 2 and 3 (the same idempotency key is reused).
var backoffs = [maxRetries]time.Duration{5 * time.Second, 30 * time.Second, 30 * time.Second}

// ErrUnconfigured means a key file is missing or empty (or the base URL is not an absolute https URL). No request is
// made.
var ErrUnconfigured = errors.New("notify: hub is not configured")

// Config is what the four key files hold right now.
type Config struct {
	Key, ClientID, ClientSecret, BaseURL string
}

// host is the base URL's host, masked beside the credentials.
func (c Config) host() string {
	u, err := url.Parse(c.BaseURL)
	if err != nil {
		return ""
	}
	return u.Host
}

// LoadConfig reads the four files from dir. Any missing or empty file is ErrUnconfigured.
func LoadConfig(dir string) (Config, error) {
	read := func(name string) string {
		b, err := os.ReadFile(filepath.Join(dir, name))
		if err != nil {
			return ""
		}
		return strings.TrimSpace(string(b))
	}
	c := Config{Key: read(keyFile), ClientID: read(clientIDFile), ClientSecret: read(secretFile), BaseURL: read(baseURLFile)}
	if c.Key == "" || c.ClientID == "" || c.ClientSecret == "" || c.BaseURL == "" {
		return Config{}, ErrUnconfigured
	}
	u, err := url.Parse(c.BaseURL)
	if err != nil || u.Host == "" || u.Scheme != "https" {
		return Config{}, ErrUnconfigured
	}
	c.BaseURL = strings.TrimRight(c.BaseURL, "/")
	return c, nil
}

// Reply is the part of the hub's answer the sender looks at.
type Reply struct {
	Status     int
	RetryAfter string
	Body       []byte
}

// PostFunc sends one JSON body to POST {base}/v1/messages with cfg's credentials. A transport failure is an error.
type PostFunc func(ctx context.Context, cfg Config, body []byte) (Reply, error)

type key struct{ app, job, result string }

type entry struct {
	sentAt     time.Time
	suppressed int
}

type item struct {
	text string
	idem string
}

// Hub is the alert sink. Notify and Alert never block: a message is queued and a goroutine (Run) delivers it.
type Hub struct {
	clk    clock.Clock
	log    *logx.Logger
	keyDir string
	post   PostFunc
	seq    atomic.Uint64

	mu   sync.Mutex
	seen map[key]*entry
	out  chan item
}

// NewHub returns a Hub that reads credentials from keyDir on every send and posts over client (nil gets a plain
// client). Redirects are never followed whatever the client says.
func NewHub(clk clock.Clock, log *logx.Logger, keyDir string, client *http.Client) *Hub {
	c := http.Client{}
	if client != nil {
		c = *client
	}
	c.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	return NewHubWithPost(clk, log, keyDir, func(ctx context.Context, cfg Config, body []byte) (Reply, error) {
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, cfg.BaseURL+"/v1/messages", bytes.NewReader(body))
		if err != nil {
			return Reply{}, errors.New("build request failed")
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Accept", "application/json")
		req.Header.Set("Authorization", "Bearer "+cfg.Key)
		req.Header.Set("CF-Access-Client-Id", cfg.ClientID)
		req.Header.Set("CF-Access-Client-Secret", cfg.ClientSecret)
		resp, err := c.Do(req)
		if err != nil {
			return Reply{}, err // the caller masks the text: a transport error names the URL
		}
		defer resp.Body.Close()
		data, _ := io.ReadAll(io.LimitReader(resp.Body, maxReplyBody))
		return Reply{Status: resp.StatusCode, RetryAfter: resp.Header.Get("Retry-After"), Body: data}, nil
	})
}

// NewHubWithPost returns a Hub that delivers through post (tests).
func NewHubWithPost(clk clock.Clock, log *logx.Logger, keyDir string, post PostFunc) *Hub {
	return &Hub{
		clk: clk, log: log, keyDir: keyDir, post: post,
		seen: map[key]*entry{}, out: make(chan item, queueLen),
	}
}

// sanitize makes s safe for the hub body: invalid UTF-8 becomes "?", control characters other than LF become a space,
// then every secret value is replaced by ***, and the text is cut by bytes at a rune boundary to MaxBody.
func sanitize(s string, secrets []string) string {
	s = strings.ToValidUTF8(s, "?")
	s = strings.Map(func(r rune) rune {
		if unicode.IsControl(r) && r != '\n' {
			return ' '
		}
		return r
	}, s)
	s = maskValues(s, secrets)
	s = strings.TrimSpace(s)
	if len(s) > MaxBody {
		cut := MaxBody
		for cut > 0 && !utf8.RuneStart(s[cut]) {
			cut--
		}
		s = s[:cut]
	}
	if s == "" {
		return "(no text)"
	}
	return s
}

// maskValues replaces each non-empty secret (longest first, so a URL is masked before its host) with ***.
func maskValues(s string, secrets []string) string {
	list := make([]string, 0, len(secrets))
	for _, v := range secrets {
		if v != "" {
			list = append(list, v)
		}
	}
	sort.Slice(list, func(i, j int) bool { return len(list[i]) > len(list[j]) })
	for _, v := range list {
		s = strings.ReplaceAll(s, v, "***")
	}
	return s
}

func (c Config) secrets() []string {
	return []string{c.Key, c.ClientID, c.ClientSecret, c.BaseURL, c.host()}
}

// idemPart makes one idempotency-key component safe: bytes outside [A-Za-z0-9._:-] become "_".
func idemPart(s string) string {
	b := []byte(s)
	for i, c := range b {
		ok := c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '.' || c == '_' || c == ':' || c == '-'
		if !ok {
			b[i] = '_'
		}
	}
	return string(b)
}

func idemKey(parts ...string) string {
	clean := make([]string, len(parts))
	for i, p := range parts {
		clean[i] = idemPart(p)
	}
	k := strings.Join(clean, ":")
	if len(k) > maxKeyLen {
		// keep the tail: it carries the time and counter that make the key unique
		const tail = 60
		k = k[:maxKeyLen-tail] + k[len(k)-tail:]
	}
	return k
}

// decide applies the collapse rule: it returns the text to send, or false when the alert is suppressed.
func (h *Hub) decide(k key, msg string) (string, bool) {
	now := h.clk.Now()
	h.mu.Lock()
	defer h.mu.Unlock()
	e := h.seen[k]
	if e != nil && now.Sub(e.sentAt) < CollapseWindow {
		e.suppressed++
		return "", false
	}
	text := msg
	if e != nil && e.suppressed > 0 {
		text = fmt.Sprintf("%s (%d more since %s)", msg, e.suppressed, e.sentAt.UTC().Format("15:04Z"))
	}
	if len(h.seen) >= maxEntries { // bound the table: forget what is past its window
		for kk, ee := range h.seen {
			if now.Sub(ee.sentAt) >= CollapseWindow {
				delete(h.seen, kk)
			}
		}
	}
	h.seen[k] = &entry{sentAt: now}
	return text, true
}

// Notify sends a state-change alert. State alerts are never collapsed: each is sent once per change by the caller, and
// a repeated "down" or "parked" after a recovery must reach the operator. Only the bounded queue limits them.
func (h *Hub) Notify(msg string) {
	n := h.seq.Add(1)
	h.enqueue(item{text: msg, idem: idemKey("jobs", "state", strconv.FormatInt(h.clk.Now().UnixNano(), 10), strconv.FormatUint(n, 10))})
}

// Alert sends a run alert, collapsed per (app, job, result).
func (h *Hub) Alert(app, job, result, msg string) {
	text, ok := h.decide(key{app, job, result}, msg)
	if !ok {
		return
	}
	n := h.seq.Add(1)
	h.enqueue(item{text: text, idem: idemKey("jobs", app, job, result, strconv.FormatInt(h.clk.Now().Unix(), 10), strconv.FormatUint(n, 10))})
}

func (h *Hub) enqueue(it item) {
	select {
	case h.out <- it:
	default:
		h.log.Printf("notify dropped queue_full=%d", queueLen)
	}
}

// Run delivers queued messages until ctx ends.
func (h *Hub) Run(ctx context.Context) {
	for {
		select {
		case <-ctx.Done():
			return
		case it := <-h.out:
			h.deliver(ctx, it)
		}
	}
}

// deliver sends one message with bounded retries. It never panics out and never logs a key, URL or body.
func (h *Hub) deliver(ctx context.Context, it item) {
	var cfg Config
	defer func() {
		if r := recover(); r != nil {
			h.log.Printf("notify dropped reason=post_panicked err=%q", maskValues(fmt.Sprint(r), cfg.secrets()))
		}
	}()
	cfg, err := LoadConfig(h.keyDir)
	if err != nil {
		h.log.Printf("notify no key, nothing sent")
		return
	}
	retries := 0
	reread := false
	// retry waits for the next backoff (or the Retry-After if smaller); false means give up.
	retry := func(reason string, ra time.Duration) bool {
		if retries >= maxRetries {
			h.log.Printf("notify dropped reason=%s retries_exhausted=%d", reason, maxRetries)
			return false
		}
		wait := backoffs[retries]
		if ra >= 0 && ra < wait {
			wait = ra
		}
		retries++
		h.log.Printf("notify retry reason=%s attempt=%d wait=%s", reason, retries, wait)
		select {
		case <-h.clk.After(wait):
			return true
		case <-ctx.Done():
			h.log.Printf("notify dropped reason=shutdown")
			return false
		}
	}
	for {
		body, err := json.Marshal(map[string]any{
			"app_id":          AppID,
			"channel":         Channel,
			"idempotency_key": it.idem,
			"payload":         map[string]any{},
			"display":         map[string]string{"title": Title, "body": sanitize(it.text, cfg.secrets())},
		})
		if err != nil {
			h.log.Printf("notify dropped reason=marshal_failed")
			return
		}
		rep, err := h.attempt(ctx, cfg, body)
		if err != nil {
			if !retry("post_failed err="+strconv.Quote(sanitize(err.Error(), cfg.secrets())), -1) {
				return
			}
			continue
		}
		st := rep.Status
		switch {
		case st >= 200 && st < 300:
			if unrouted(rep.Body) {
				h.log.Printf("notify unrouted status=%d", st)
			}
			return
		case st >= 300 && st < 400:
			h.log.Printf("notify dropped reason=access rejected status=%d", st)
			return
		case st == http.StatusUnauthorized:
			if reread {
				h.log.Printf("notify dropped reason=key rejected status=%d", st)
				return
			}
			reread = true
			fresh, err := LoadConfig(h.keyDir)
			if err != nil {
				h.log.Printf("notify no key, nothing sent")
				return
			}
			cfg = fresh
		case st == http.StatusRequestTimeout || st >= 500:
			if !retry(fmt.Sprintf("status=%d", st), -1) {
				return
			}
		case st == http.StatusTooManyRequests:
			ra, has := retryAfter(rep.RetryAfter)
			if !has {
				h.log.Printf("notify dropped reason=rate limited status=%d", st)
				return
			}
			if !retry(fmt.Sprintf("status=%d", st), ra) {
				return
			}
		default:
			h.log.Printf("notify dropped reason=rejected status=%d", st)
			return
		}
	}
}

// attempt makes one request bounded by PostTimeout on the injected clock.
func (h *Hub) attempt(ctx context.Context, cfg Config, body []byte) (Reply, error) {
	pctx, cancel := context.WithCancel(ctx)
	defer cancel()
	deadline := h.clk.After(PostTimeout)
	done := make(chan struct{})
	defer close(done)
	go func() {
		select {
		case <-deadline:
			cancel()
		case <-done:
		}
	}()
	return h.post(pctx, cfg, body)
}

// retryAfter parses a Retry-After in seconds. has is false when the header is absent; an unreadable value counts as
// present and waits the full backoff (-1).
func retryAfter(v string) (time.Duration, bool) {
	v = strings.TrimSpace(v)
	if v == "" {
		return 0, false
	}
	secs, err := strconv.Atoi(v)
	if err != nil || secs < 0 {
		return -1, true
	}
	if secs > 3600 {
		secs = 3600 // clamped again to the backoff by the caller; keeps Duration math safe
	}
	return time.Duration(secs) * time.Second, true
}

// unrouted reports whether a 2xx answer says the message matched no route (accepted, but not delivered).
func unrouted(body []byte) bool {
	var r struct {
		Status  string `json:"status"`
		Message struct {
			Status string `json:"status"`
		} `json:"message"`
	}
	if json.Unmarshal(body, &r) != nil {
		return false
	}
	return r.Status == "unrouted" || r.Message.Status == "unrouted"
}
