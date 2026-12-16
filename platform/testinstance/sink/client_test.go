//go:build notifsclient

package main

import (
	"bytes"
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	platform "github.com/gpropersi/apps/platform/testinstance/sink/internal/notifsclient"
)

const (
	testKey    = "bearer-key-0123456789distinct"
	testSecret = "access-secret-9876543210distinct"
	testID     = "access-client-id-abcdefdistinct"
)

// seen is one request as the sink received it, captured by a wrapper in front of the sink.
type seen struct {
	header http.Header
	url    string
	body   string
}

func TestNotifsClientAgainstSink(t *testing.T) {
	srv, record, logs := newTestSink(t)
	inner := srv.Config.Handler
	var mu sync.Mutex
	var reqs []seen
	front := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		mu.Lock()
		reqs = append(reqs, seen{header: r.Header.Clone(), url: r.URL.String(), body: string(b)})
		mu.Unlock()
		r.Body = io.NopCloser(bytes.NewReader(b))
		inner.ServeHTTP(w, r)
	}))
	defer front.Close()

	dir := t.TempDir()
	for name, v := range map[string]string{
		"notifs-key": testKey, "notifs-access-client-id": testID, "notifs-access-client-secret": testSecret,
		"notifs-base-url": front.URL,
	} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(v+"\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	c := platform.NewNotifsClient(dir, "apps_birthdays")
	ctx := context.Background()

	res, err := c.Send(ctx, platform.Message{Channel: "reminders", IdempotencyKey: "idem-1", Recipient: "a@example.test", Via: "both", Title: "Birthday", Body: "Alex turns 30"})
	if err != nil || res.MessageID != "sink-1" || res.Duplicate {
		t.Fatalf("send: %+v %v", res, err)
	}
	res, err = c.Send(ctx, platform.Message{Channel: "reminders", IdempotencyKey: "idem-1", Recipient: "a@example.test", Title: "Birthday", Body: "Alex turns 30"})
	if err != nil || !res.Duplicate {
		t.Fatalf("repeat send should be a duplicate: %+v %v", res, err)
	}
	if err := c.EnsurePublisher(ctx); err != nil {
		t.Fatalf("publisher: %v", err)
	}
	id, err := c.CreatePersonalDestination(ctx, "a@example.test", platform.PersonalDestinationInput{Label: "l", Type: "discord"})
	if err != nil || id == 0 {
		t.Fatalf("create destination: %d %v", id, err)
	}
	state, err := c.LookupPersonalDestinations(ctx, "a@example.test", []int64{id})
	if err != nil || state[id] != platform.DestDeliverable {
		t.Fatalf("lookup: %v %v", state, err)
	}
	if _, err := c.Provision(ctx, "a@example.test"); err != nil {
		t.Fatalf("provision: %v", err)
	}
	if _, err := c.ResetPassword(ctx, "a@example.test"); err != nil {
		t.Fatalf("reset: %v", err)
	}
	if err := c.DeletePersonalDestination(ctx, "a@example.test", id); err != nil {
		t.Fatalf("delete: %v", err)
	}
	state, err = c.LookupPersonalDestinations(ctx, "a@example.test", []int64{id})
	if err != nil || state[id] != platform.DestGone {
		t.Fatalf("lookup after delete: %v %v", state, err)
	}

	got := lines(t, record)
	if len(got) != 9 {
		t.Fatalf("want 9 record lines (one per call), got %d", len(got))
	}
	for _, l := range got {
		if strings.Split(l, "\t")[4] != "apps_birthdays" {
			t.Fatalf("a record line lacks the app id: %q", l)
		}
	}
	first := strings.Split(got[0], "\t")
	if first[4] != "apps_birthdays" || first[5] != "idem-1" || first[6] != "Birthday" || first[7] != "Alex turns 30" {
		t.Fatalf("send line: %q", got[0])
	}

	// The secrets travel in exactly the two headers and nowhere else: not the record, not an answer's log line, not a
	// URL or a body.
	recordBytes, _ := os.ReadFile(record)
	for _, secret := range []string{testKey, testSecret} {
		if bytes.Contains(recordBytes, []byte(secret)) {
			t.Fatalf("record holds a secret")
		}
		if strings.Contains(logs.String(), secret) {
			t.Fatalf("sink log holds a secret")
		}
	}
	mu.Lock()
	defer mu.Unlock()
	if len(reqs) != 9 {
		t.Fatalf("captured %d requests", len(reqs))
	}
	for _, rq := range reqs {
		if rq.header.Get("Authorization") != "Bearer "+testKey || rq.header.Get("CF-Access-Client-Secret") != testSecret {
			t.Fatalf("the secrets are missing from their headers")
		}
		if strings.Contains(rq.url, testKey) || strings.Contains(rq.url, testSecret) ||
			strings.Contains(rq.body, testKey) || strings.Contains(rq.body, testSecret) {
			t.Fatalf("a secret appears outside the two headers")
		}
		for name, vals := range rq.header {
			if name == "Authorization" || name == "Cf-Access-Client-Secret" {
				continue
			}
			for _, v := range vals {
				if strings.Contains(v, testKey) || strings.Contains(v, testSecret) {
					t.Fatalf("a secret appears in header %s", name)
				}
			}
		}
	}
}
