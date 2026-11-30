package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

const testHook = "https://discord.example.invalid/api/webhooks/000/placeholder-token"

func drainSink(d *Discord) []string {
	var out []string
	for {
		select {
		case m := <-d.out:
			out = append(out, m)
		default:
			return out
		}
	}
}

func TestDiscordMaskPrefixAndCut(t *testing.T) {
	d := NewDiscordWithPost(nil, testHook, nil)
	d.Send("leak " + testHook + " " + strings.Repeat("x", 3000))
	d.Send(alertPrefix + "already prefixed")
	got := drainSink(d)
	if len(got) != 2 {
		t.Fatalf("want 2 queued messages, got %d", len(got))
	}
	if strings.Contains(got[0], testHook) || !strings.Contains(got[0], "***") {
		t.Fatalf("webhook not masked: %q", got[0])
	}
	if n := len([]rune(got[0])); n > MaxText {
		t.Fatalf("text has %d chars, max %d", n, MaxText)
	}
	if !strings.HasPrefix(got[0], alertPrefix) {
		t.Fatalf("message lacks the prefix: %q", got[0])
	}
	if got[1] != alertPrefix+"already prefixed" {
		t.Fatalf("an already prefixed message must not be prefixed twice: %q", got[1])
	}
}

func TestDiscordPayloadAndFailedPostDoesNotStopNext(t *testing.T) {
	var mu sync.Mutex
	var bodies [][]byte
	post := func(_ context.Context, b []byte) error {
		mu.Lock()
		defer mu.Unlock()
		bodies = append(bodies, b)
		return errors.New("boom " + testHook)
	}
	var logs bytes.Buffer
	var lmu sync.Mutex
	logf := func(f string, a ...any) {
		lmu.Lock()
		defer lmu.Unlock()
		logs.WriteString(strings.TrimSpace(fmt.Sprintf(f, a...)) + "\n")
	}
	d := NewDiscordWithPost(logf, testHook, post)
	d.Send("one @everyone")
	d.Send("two")
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { d.Run(ctx); close(done) }()
	deadline := time.Now().Add(5 * time.Second)
	for {
		mu.Lock()
		n := len(bodies)
		mu.Unlock()
		if n == 2 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("both messages must be attempted even though the first post failed")
		}
		time.Sleep(5 * time.Millisecond)
	}
	cancel()
	<-done
	lmu.Lock()
	l := logs.String()
	lmu.Unlock()
	if strings.Contains(l, testHook) || !strings.Contains(l, "rc=fail") || !strings.Contains(l, "***") || !strings.Contains(l, "dur=") {
		t.Fatalf("the failed post must be logged with rc, duration and the webhook masked, got %q", l)
	}
	var p struct {
		Content string `json:"content"`
		Allowed struct {
			Parse []string `json:"parse"`
		} `json:"allowed_mentions"`
	}
	if err := json.Unmarshal(bodies[0], &p); err != nil {
		t.Fatal(err)
	}
	if p.Allowed.Parse == nil || len(p.Allowed.Parse) != 0 {
		t.Fatalf("allowed_mentions.parse must be an empty list, got %s", bodies[0])
	}
	if !strings.HasPrefix(p.Content, alertPrefix) {
		t.Fatalf("content %q lacks the prefix", p.Content)
	}
}

func TestDiscordPanicInPostDoesNotStopDelivery(t *testing.T) {
	var mu sync.Mutex
	calls := 0
	post := func(context.Context, []byte) error {
		mu.Lock()
		calls++
		n := calls
		mu.Unlock()
		if n == 1 {
			panic("post exploded")
		}
		return nil
	}
	d := NewDiscordWithPost(nil, testHook, post)
	d.Send("one")
	d.Send("two")
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { d.Run(ctx); close(done) }()
	deadline := time.Now().Add(5 * time.Second)
	for {
		mu.Lock()
		n := calls
		mu.Unlock()
		if n == 2 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("a panic in one post must not stop the next delivery")
		}
		time.Sleep(5 * time.Millisecond)
	}
	cancel()
	<-done
}

func TestDiscordFlushDeliversQueuedAtShutdown(t *testing.T) {
	calls := 0
	d := NewDiscordWithPost(nil, testHook, func(context.Context, []byte) error { calls++; return nil })
	d.Send("one")
	d.Send("two")
	d.Flush(context.Background())
	if calls != 2 || len(d.out) != 0 {
		t.Fatalf("flush must deliver everything queued: calls=%d left=%d", calls, len(d.out))
	}
	d.Send("three")
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	d.Flush(ctx) // an expired flush budget drops (and logs) rather than blocking
	if calls != 2 || len(d.out) != 0 {
		t.Fatalf("an expired flush must drop without posting: calls=%d left=%d", calls, len(d.out))
	}
}

func TestDiscordDoesNotFollowRedirects(t *testing.T) {
	target := 0
	dest := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { target++ }))
	defer dest.Close()
	src := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, dest.URL, http.StatusTemporaryRedirect)
	}))
	defer src.Close()
	d := NewDiscord(nil, src.URL+"/hook", src.Client())
	if err := d.post(context.Background(), []byte(`{}`)); err == nil {
		t.Fatal("a redirect answer must be a failed post")
	}
	if target != 0 {
		t.Fatal("the redirect target must never be contacted")
	}
}

func TestDiscordPostTimeoutIsBounded(t *testing.T) {
	d := NewDiscordWithPost(nil, testHook, func(ctx context.Context, _ []byte) error {
		dl, ok := ctx.Deadline()
		if !ok || time.Until(dl) > PostTimeout {
			t.Errorf("the post context must carry a deadline of at most %s", PostTimeout)
		}
		return nil
	})
	d.deliver(context.Background(), "x")
}

func TestDiscordQueueDropsAreLogged(t *testing.T) {
	var logs bytes.Buffer
	d := NewDiscordWithPost(func(f string, a ...any) { logs.WriteString(fmt.Sprintf(f, a...)) }, testHook, nil)
	for i := 0; i < queueLen+3; i++ {
		d.Send("m")
	}
	if n := len(d.out); n != queueLen {
		t.Fatalf("queue holds %d, want %d", n, queueLen)
	}
	if !strings.Contains(logs.String(), "queue_full") {
		t.Fatalf("a drop must be logged, got %q", logs.String())
	}
}

func TestDiscordHTTPPost(t *testing.T) {
	var got string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b := make([]byte, 4096)
		n, _ := r.Body.Read(b)
		got = string(b[:n])
		w.WriteHeader(http.StatusNoContent)
	}))
	defer srv.Close()
	d := NewDiscord(nil, srv.URL+"/hook", srv.Client())
	if err := d.post(context.Background(), []byte(`{"content":"x"}`)); err != nil || got != `{"content":"x"}` {
		t.Fatalf("post: err=%v body=%q", err, got)
	}
	srv.Close()
	err := d.post(context.Background(), []byte(`{}`))
	if err == nil || strings.Contains(err.Error(), srv.URL) || !strings.Contains(err.Error(), "***") {
		t.Fatalf("a transport error must be returned with the URL masked (***), got %v", err)
	}
}

func TestLoadEnv(t *testing.T) {
	dir := t.TempDir()
	write := func(s string) string {
		p := filepath.Join(dir, "status.env")
		if err := os.WriteFile(p, []byte(s), 0o600); err != nil {
			t.Fatal(err)
		}
		return p
	}
	if v, err := LoadEnv(write("# note\n\nDISCORD_WEBHOOK=" + testHook + "\n")); err != nil || v != testHook {
		t.Fatalf("valid file: %q %v", v, err)
	}
	for name, body := range map[string]string{
		"extra key":   "DISCORD_WEBHOOK=" + testHook + "\nOTHER=1\n",
		"duplicate":   "DISCORD_WEBHOOK=" + testHook + "\nDISCORD_WEBHOOK=" + testHook + "\n",
		"missing":     "# nothing\n",
		"not https":   "DISCORD_WEBHOOK=http://x.example.invalid/a\n",
		"no equals":   "DISCORD_WEBHOOK\n",
		"quoted":      "DISCORD_WEBHOOK=\"" + testHook + "\"\n",
		"wrong key":   "OTHER=" + testHook + "\n",
		"empty value": "DISCORD_WEBHOOK=\n",
		"no host":     "DISCORD_WEBHOOK=https:///x\n",
		"bad escape":  "DISCORD_WEBHOOK=https://%zz\n",
		"credentials": "DISCORD_WEBHOOK=https://user@host.example.invalid/x\n",
	} {
		_, err := LoadEnv(write(body))
		if err == nil {
			t.Errorf("%s: want an error", name)
		} else if strings.Contains(err.Error(), testHook) || !strings.Contains(err.Error(), "status.env") {
			t.Errorf("%s: the error must name the file and never the value: %v", name, err)
		}
	}
	if _, err := LoadEnv(filepath.Join(dir, "absent")); err == nil || !strings.Contains(err.Error(), "status.env") {
		t.Errorf("a missing file must be an error naming status.env, got %v", err)
	}
}

func TestRunAlertRefusesBadEnv(t *testing.T) {
	dir := t.TempDir()
	bad := filepath.Join(dir, "status.env")
	if err := os.WriteFile(bad, []byte("DISCORD_WEBHOOK=nope\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{bad, filepath.Join(dir, "absent.env")} {
		env := map[string]string{"STATUS_ENV_FILE": path, "STATUS_STATE_DIR": dir}
		err := RunAlert(context.Background(), func(k string) string { return env[k] }, "test")
		if err == nil || !strings.Contains(err.Error(), "status.env") || strings.Contains(err.Error(), "nope") {
			t.Fatalf("want an error naming status.env without the value, got %v", err)
		}
	}
}
