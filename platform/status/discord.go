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
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

// The Discord sender mirrors platform/jobs/internal/notify (Go's internal rule keeps that package out of reach) and
// is held to the same cases: the webhook never reaches a log or a message, mentions are disabled (the empty
// allowed_mentions.parse list, so an app name never pings), the text is prefixed, masked and cut, a post has a 30 s
// timeout, and a failed post only logs.

const (
	// PostTimeout bounds one webhook post.
	PostTimeout = 30 * time.Second
	// MaxText is the longest message sent, in characters.
	MaxText = 1900
	// WebhookKey is the one key status.env may hold.
	WebhookKey = "DISCORD_WEBHOOK"

	queueLen     = 64
	maxEnvBytes  = 8192
	envFileLabel = "status.env"
)

// PostFunc sends one JSON body to the webhook.
type PostFunc func(ctx context.Context, body []byte) error

// Discord is the alert sink. Send never blocks: a message is queued and Run posts it.
type Discord struct {
	logf    func(format string, args ...any)
	webhook string
	post    PostFunc
	out     chan string
}

// NewDiscord returns a sink that posts to webhook over client (nil gets a client with the 30 s timeout).
func NewDiscord(logf func(string, ...any), webhook string, client *http.Client) *Discord {
	if client == nil {
		client = &http.Client{Timeout: PostTimeout}
	}
	// Never follow a redirect: a 307/308 would re-POST the alert (and the webhook path) elsewhere.
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	d := NewDiscordWithPost(logf, webhook, nil)
	d.post = func(ctx context.Context, body []byte) error {
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, webhook, bytes.NewReader(body))
		if err != nil {
			return fmt.Errorf("build request: %s", d.mask(err.Error()))
		}
		req.Header.Set("Content-Type", "application/json")
		resp, err := client.Do(req)
		if err != nil {
			return fmt.Errorf("post: %s", d.mask(err.Error())) // a transport error carries the URL
		}
		defer resp.Body.Close()
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		if resp.StatusCode < 200 || resp.StatusCode > 299 {
			return fmt.Errorf("webhook answered http %d", resp.StatusCode)
		}
		return nil
	}
	return d
}

// NewDiscordWithPost returns a sink that delivers through post (tests).
func NewDiscordWithPost(logf func(string, ...any), webhook string, post PostFunc) *Discord {
	if logf == nil {
		logf = func(string, ...any) {}
	}
	return &Discord{logf: logf, webhook: webhook, post: post, out: make(chan string, queueLen)}
}

// mask removes the webhook URL and control characters, and cuts the text to MaxText characters.
func (d *Discord) mask(s string) string {
	s = strings.ToValidUTF8(s, "?")
	if d.webhook != "" {
		s = strings.ReplaceAll(s, d.webhook, "***")
	}
	s = strings.Map(func(r rune) rune {
		if unicode.IsControl(r) && r != '\n' {
			return ' '
		}
		return r
	}, s)
	s = strings.TrimSpace(s)
	if utf8.RuneCountInString(s) > MaxText {
		s = string([]rune(s)[:MaxText])
	}
	return s
}

// Send queues one state-change alert (never collapsed). A full queue drops the message and logs it.
func (d *Discord) Send(msg string) {
	if !strings.HasPrefix(msg, alertPrefix) {
		msg = alertPrefix + msg
	}
	text := d.mask(msg)
	select {
	case d.out <- text:
	default:
		d.logf("notify dropped queue_full=%d", queueLen)
	}
}

// Run delivers queued messages until ctx ends.
func (d *Discord) Run(ctx context.Context) {
	for {
		select {
		case <-ctx.Done():
			return
		case text := <-d.out:
			// A shutdown signal does not abort a post already started: it is bounded by PostTimeout.
			d.deliver(context.WithoutCancel(ctx), text)
		}
	}
}

// Flush delivers what is still queued, bounded by ctx; messages left when ctx ends are logged as dropped. RunAlert
// calls it after Run returns on shutdown, so an alert queued in the last tick is not lost to a redeploy.
func (d *Discord) Flush(ctx context.Context) {
	for {
		select {
		case text := <-d.out:
			if ctx.Err() != nil {
				d.logf("notify dropped at shutdown")
				continue
			}
			d.deliver(ctx, text)
		default:
			return
		}
	}
}

func (d *Discord) deliver(ctx context.Context, text string) {
	body, err := json.Marshal(map[string]any{
		"content":          text,
		"allowed_mentions": map[string]any{"parse": []string{}},
	})
	if err != nil {
		d.logf("notify marshal_failed err=%q", err.Error())
		return
	}
	pctx, cancel := context.WithTimeout(ctx, PostTimeout)
	defer cancel()
	start := time.Now()
	err = d.safePost(pctx, body)
	dur := time.Since(start).Milliseconds()
	if err != nil {
		// A failed post never stops the next delivery and never affects evaluation.
		d.logf("notify post rc=fail dur=%dms err=%q", dur, d.mask(err.Error()))
		return
	}
	d.logf("notify post rc=ok dur=%dms", dur)
}

// safePost turns a panic in the post into an error.
func (d *Discord) safePost(ctx context.Context, body []byte) (err error) {
	defer func() {
		if r := recover(); r != nil {
			err = fmt.Errorf("post panicked: %v", r)
		}
	}()
	return d.post(ctx, body)
}

// validWebhookURL fails closed: the value must parse as an https URL with a host and no embedded credentials.
func validWebhookURL(v string) bool {
	u, err := url.Parse(v)
	return err == nil && u.Scheme == "https" && u.Host != "" && u.User == nil
}

// LoadEnv reads status.env as literal KEY=VALUE lines (no quoting, no expansion). It allows exactly one key,
// DISCORD_WEBHOOK, with an https:// value; blank lines and # comments are skipped. Any other key, a duplicate, a
// malformed line or a missing key is an error, so the alerter refuses to start. Errors never include the value and
// name the file.
func LoadEnv(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", fmt.Errorf("%s: %w", envFileLabel, err)
	}
	defer f.Close()
	b, err := io.ReadAll(io.LimitReader(f, maxEnvBytes+1))
	if err != nil {
		return "", fmt.Errorf("%s: %w", envFileLabel, err)
	}
	if len(b) > maxEnvBytes {
		return "", errors.New(envFileLabel + ": file is too large")
	}
	var hook string
	seen := false
	for i, line := range strings.Split(string(b), "\n") {
		line = strings.TrimSuffix(line, "\r")
		if strings.TrimSpace(line) == "" || strings.HasPrefix(strings.TrimSpace(line), "#") {
			continue
		}
		k, v, ok := strings.Cut(line, "=")
		if !ok {
			return "", fmt.Errorf("%s: line %d is not KEY=VALUE", envFileLabel, i+1)
		}
		if k != WebhookKey {
			return "", fmt.Errorf("%s: line %d has an unexpected key (only %s is allowed)", envFileLabel, i+1, WebhookKey)
		}
		if seen {
			return "", fmt.Errorf("%s: line %d repeats %s", envFileLabel, i+1, WebhookKey)
		}
		seen = true
		if !strings.HasPrefix(v, "https://") || strings.ContainsAny(v, " \t\"'") || len(v) <= len("https://") || !validWebhookURL(v) {
			return "", fmt.Errorf("%s: %s must be an https:// URL without spaces or quotes", envFileLabel, WebhookKey)
		}
		hook = v
	}
	if !seen {
		return "", fmt.Errorf("%s: %s is missing", envFileLabel, WebhookKey)
	}
	return hook, nil
}
