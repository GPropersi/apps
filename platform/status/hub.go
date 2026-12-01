package main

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
	"time"
	"unicode"
	"unicode/utf8"
)

// The hub sender mirrors platform/jobs/internal/notify (Go's internal rule keeps that package out of reach) minus the
// collapse, which the alerter never had: it delivers the alerter's state-change alerts to the notifs hub as the platform
// sender `apps_platform`, channel `status`. There is no webhook path and no fallback: a missing key sends nothing
// (logged), a hub outage retries a few times and then drops with a log line. The key, the Access client secret and the
// base URL never reach a log or a message, and a failed post never stops the next delivery.

const (
	// PostTimeout bounds one hub request.
	PostTimeout = 10 * time.Second
	// MaxBody is the longest display body sent, in bytes (the hub's display.body limit).
	MaxBody = 4000
	// HubTitle is the display title of every message.
	HubTitle = "platform-status"
	// HubAppID and HubChannel identify the sender to the hub.
	HubAppID   = "apps_platform"
	HubChannel = "status"

	// Key files inside the key directory (the platform-notifs-key helper writes exactly these four).
	keyFile      = "notifs-key"
	clientIDFile = "notifs-access-client-id"
	secretFile   = "notifs-access-client-secret"
	baseURLFile  = "notifs-base-url"

	maxKeyLen    = 200
	maxReplyBody = 1 << 20
	queueLen     = 64
	maxRetries   = 3
)

// backoffs are the waits before retry 1, 2 and 3 (the same idempotency key is reused).
var backoffs = [maxRetries]time.Duration{5 * time.Second, 30 * time.Second, 30 * time.Second}

// ErrUnconfigured means a key file is missing or empty (or the base URL is not an absolute https URL). No request is
// made.
var ErrUnconfigured = errors.New("hub is not configured")

// HubConfig is what the four key files hold right now.
type HubConfig struct {
	Key, ClientID, ClientSecret, BaseURL string
}

func (c HubConfig) host() string {
	u, err := url.Parse(c.BaseURL)
	if err != nil {
		return ""
	}
	return u.Host
}

// secrets are the values masked out of every log line and body.
func (c HubConfig) secrets() []string {
	return []string{c.Key, c.ClientID, c.ClientSecret, c.BaseURL, c.host()}
}

// LoadHubConfig reads the four files from dir. Any missing or empty file is ErrUnconfigured.
func LoadHubConfig(dir string) (HubConfig, error) {
	read := func(name string) string {
		b, err := os.ReadFile(filepath.Join(dir, name))
		if err != nil {
			return ""
		}
		return strings.TrimSpace(string(b))
	}
	c := HubConfig{Key: read(keyFile), ClientID: read(clientIDFile), ClientSecret: read(secretFile), BaseURL: read(baseURLFile)}
	if c.Key == "" || c.ClientID == "" || c.ClientSecret == "" || c.BaseURL == "" {
		return HubConfig{}, ErrUnconfigured
	}
	u, err := url.Parse(c.BaseURL)
	if err != nil || u.Host == "" || u.Scheme != "https" {
		return HubConfig{}, ErrUnconfigured
	}
	c.BaseURL = strings.TrimRight(c.BaseURL, "/")
	return c, nil
}

// HubReply is the part of the hub's answer the sender looks at.
type HubReply struct {
	Status     int
	RetryAfter string
	Body       []byte
}

// PostFunc sends one JSON body to POST {base}/v1/messages with cfg's credentials. A transport failure is an error.
type PostFunc func(ctx context.Context, cfg HubConfig, body []byte) (HubReply, error)

type hubItem struct {
	text string
	idem string
}

// Hub is the alert sink. SendAlert never blocks: a message is queued and Run delivers it.
type Hub struct {
	logf   func(format string, args ...any)
	keyDir string
	post   PostFunc
	out    chan hubItem
	// after is the wait source for backoffs and the post timeout (tests replace it with a fake clock).
	after func(time.Duration) <-chan time.Time
}

// NewHub returns a Hub that reads credentials from keyDir on every send and posts over client (nil gets a plain
// client). Redirects are never followed whatever the client says.
func NewHub(logf func(string, ...any), keyDir string, client *http.Client) *Hub {
	c := http.Client{}
	if client != nil {
		c = *client
	}
	c.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	return NewHubWithPost(logf, keyDir, func(ctx context.Context, cfg HubConfig, body []byte) (HubReply, error) {
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, cfg.BaseURL+"/v1/messages", bytes.NewReader(body))
		if err != nil {
			return HubReply{}, errors.New("build request failed")
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Accept", "application/json")
		req.Header.Set("Authorization", "Bearer "+cfg.Key)
		req.Header.Set("CF-Access-Client-Id", cfg.ClientID)
		req.Header.Set("CF-Access-Client-Secret", cfg.ClientSecret)
		resp, err := c.Do(req)
		if err != nil {
			return HubReply{}, err // the caller masks the text: a transport error names the URL
		}
		defer resp.Body.Close()
		data, _ := io.ReadAll(io.LimitReader(resp.Body, maxReplyBody))
		return HubReply{Status: resp.StatusCode, RetryAfter: resp.Header.Get("Retry-After"), Body: data}, nil
	})
}

// NewHubWithPost returns a Hub that delivers through post (tests).
func NewHubWithPost(logf func(string, ...any), keyDir string, post PostFunc) *Hub {
	if logf == nil {
		logf = func(string, ...any) {}
	}
	return &Hub{logf: logf, keyDir: keyDir, post: post, out: make(chan hubItem, queueLen), after: time.After}
}

// sanitize makes s safe for the hub body: invalid UTF-8 becomes "?", control characters other than LF become a space,
// every secret value is replaced by ***, and the text is cut by bytes at a rune boundary to MaxBody.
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

// idemKey is status:<rule>:<key>:<recovery|alert>:<unix seconds of the state change>, every component sanitised and
// the whole cut to 200 (the tail, which carries the kind and the time, is kept).
func idemKey(al Alert) string {
	kind := "alert"
	if al.Recovery {
		kind = "recovery"
	}
	k := strings.Join([]string{"status", idemPart(al.Rule), idemPart(al.Key), kind, strconv.FormatInt(al.At.Unix(), 10)}, ":")
	if len(k) > maxKeyLen {
		const tail = 60
		k = k[:maxKeyLen-tail] + k[len(k)-tail:]
	}
	return k
}

// SendAlert queues one state-change alert (never collapsed). The idempotency key is built here, once, from the tick's
// time, so every retry reuses it. A full queue drops the message and logs it.
func (h *Hub) SendAlert(al Alert) {
	if al.At.IsZero() {
		// a caller that forgot the state-change time must not key every alert of a rule to year 1 (the hub would
		// de-duplicate them all)
		al.At = time.Now().UTC()
	}
	msg := al.Message
	if !strings.HasPrefix(msg, alertPrefix) {
		msg = alertPrefix + msg
	}
	select {
	case h.out <- hubItem{text: msg, idem: idemKey(al)}:
	default:
		h.logf("notify dropped queue_full=%d", queueLen)
	}
}

// Run delivers queued messages until ctx ends. A shutdown does not abort a delivery already started (the delivery runs
// on a context detached from ctx), so one in a retry loop can outlast the shutdown by up to the whole retry budget
// (about 105 s). The real bound is RunAlert's: it waits FlushTimeout (8 s) for Run, then calls Flush and exits, so a
// delivery still retrying at that point is abandoned with the process.
func (h *Hub) Run(ctx context.Context) {
	for {
		select {
		case <-ctx.Done():
			return
		case it := <-h.out:
			h.deliver(context.WithoutCancel(ctx), it)
		}
	}
}

// Flush delivers what is still queued, bounded by ctx; messages left when ctx ends are logged as dropped (with the
// count). RunAlert calls it after Run returns on shutdown, so an alert queued in the last tick is not lost to a redeploy.
func (h *Hub) Flush(ctx context.Context) {
	dropped := 0
	for {
		select {
		case it := <-h.out:
			if ctx.Err() != nil {
				dropped++
				continue
			}
			h.deliver(ctx, it)
		default:
			if dropped > 0 {
				h.logf("notify dropped at shutdown count=%d", dropped)
			}
			return
		}
	}
}

// deliver sends one message with bounded retries. It never panics out and never logs a key, URL or body.
func (h *Hub) deliver(ctx context.Context, it hubItem) {
	var cfg HubConfig
	defer func() {
		if r := recover(); r != nil {
			h.logf("notify dropped reason=post_panicked err=%q", sanitize(fmt.Sprint(r), cfg.secrets()))
		}
	}()
	cfg, err := LoadHubConfig(h.keyDir)
	if err != nil {
		h.logf("notify no key, nothing sent")
		return
	}
	retries := 0
	reread := false
	// retry waits for the next backoff (or the Retry-After if smaller); false means give up.
	retry := func(reason string, ra time.Duration) bool {
		if retries >= maxRetries {
			h.logf("notify dropped reason=%s retries_exhausted=%d", reason, maxRetries)
			return false
		}
		wait := backoffs[retries]
		if ra >= 0 && ra < wait {
			wait = ra
		}
		retries++
		h.logf("notify retry reason=%s attempt=%d wait=%s", reason, retries, wait)
		select {
		case <-h.after(wait):
			return true
		case <-ctx.Done():
			h.logf("notify dropped reason=shutdown")
			return false
		}
	}
	for {
		body, err := json.Marshal(map[string]any{
			"app_id":          HubAppID,
			"channel":         HubChannel,
			"idempotency_key": it.idem,
			"payload":         map[string]any{},
			"display":         map[string]string{"title": HubTitle, "body": sanitize(it.text, cfg.secrets())},
		})
		if err != nil {
			h.logf("notify dropped reason=marshal_failed")
			return
		}
		start := time.Now()
		rep, err := h.attempt(ctx, cfg, body)
		dur := time.Since(start).Milliseconds()
		if err != nil {
			if ctx.Err() != nil {
				h.logf("notify dropped reason=shutdown")
				return
			}
			if !retry("post_failed err="+strconv.Quote(sanitize(err.Error(), cfg.secrets())), -1) {
				return
			}
			continue
		}
		st := rep.Status
		switch {
		case st >= 200 && st < 300:
			if unrouted(rep.Body) {
				h.logf("notify unrouted status=%d", st)
			} else {
				h.logf("notify post rc=ok status=%d dur=%dms", st, dur)
			}
			return
		case st >= 300 && st < 400:
			h.logf("notify dropped reason=access rejected status=%d", st)
			return
		case st == http.StatusUnauthorized:
			if reread {
				h.logf("notify dropped reason=key rejected status=%d", st)
				return
			}
			reread = true
			fresh, err := LoadHubConfig(h.keyDir)
			if err != nil {
				h.logf("notify no key, nothing sent")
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
				h.logf("notify dropped reason=rate limited status=%d", st)
				return
			}
			if !retry(fmt.Sprintf("status=%d", st), ra) {
				return
			}
		default:
			h.logf("notify dropped reason=rejected status=%d", st)
			return
		}
	}
}

// attempt makes one request bounded by PostTimeout.
func (h *Hub) attempt(ctx context.Context, cfg HubConfig, body []byte) (HubReply, error) {
	pctx, cancel := context.WithCancel(ctx)
	defer cancel()
	deadline := h.after(PostTimeout)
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
