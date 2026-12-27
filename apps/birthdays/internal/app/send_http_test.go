package app

import (
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"
)

// sendHTTPSetup is Alice holding two dates and Bob known, with a clock that never meets the send limiter.
func sendHTTPSetup(t *testing.T) (hn *harness, ids [2]int64) {
	t.Helper()
	hn = newHarness(t)
	hn.stepClock()
	hn.viewerOf(alice)
	hn.viewerOf(bob)
	ids[0], ids[1] = hn.create(alice, sam).ID, hn.create(alice, sam).ID
	return hn, ids
}

// wantSendError asserts the status and the exact `{"error":"<code>"}` body.
func (hn *harness) wantSendError(rec *httptest.ResponseRecorder, status int, code string) {
	hn.t.Helper()
	hn.wantStatus(rec, status, code)
	if got, want := strings.TrimSpace(rec.Body.String()), `{"error":"`+code+`"}`; got != want {
		hn.t.Fatalf("body %q, want %q", got, want)
	}
}

func (hn *harness) postSend(body string) *httptest.ResponseRecorder {
	hn.t.Helper()
	return hn.as(alice, "POST", "/api/birthdays/send", body)
}

func TestSendHTTPSuccessBodies(t *testing.T) {
	t.Run("201 exact body and one queued notify-batch", func(t *testing.T) {
		hn, ids := sendHTTPSetup(t)
		rec := hn.postSend(sendBody(bob, false, ids[0], ids[1]))
		if rec.Code != 201 {
			t.Fatalf("status %d body %q", rec.Code, rec.Body.String())
		}
		if len(hn.store.sendBatches) != 1 {
			t.Fatalf("%d batches", len(hn.store.sendBatches))
		}
		batchID := hn.store.sendBatches[0].ID
		want := `{"batch_id":` + strconv.FormatInt(batchID, 10) + `,"created":2,"skipped":0}`
		if got := strings.TrimSpace(rec.Body.String()); got != want {
			t.Fatalf("body %q, want %q", got, want)
		}
		if len(hn.queue.calls) != 1 || hn.queue.calls[0].job != "notify-batch" {
			t.Fatalf("queue calls = %+v, want one notify-batch", hn.queue.calls)
		}
	})
	t.Run("200 all skipped has no batch_id", func(t *testing.T) {
		hn, ids := sendHTTPSetup(t)
		hn.store.linkGroups = []int64{1}
		for i := range hn.store.birthdays {
			hn.store.birthdays[i].LinkGroupID = 1
		}
		bobID := hn.store.users[bob].ID
		hn.store.birthdays = append(hn.store.birthdays, fBirthday{ID: 900, OwnerID: bobID, Name: "x", Month: 1, Day: 1, LinkGroupID: 1})
		rec := hn.postSend(sendBody(bob, true, ids[0]))
		if rec.Code != 200 {
			t.Fatalf("status %d body %q", rec.Code, rec.Body.String())
		}
		if got := strings.TrimSpace(rec.Body.String()); got != `{"created":0,"skipped":1}` {
			t.Fatalf("body %q", got)
		}
		if len(hn.queue.calls) != 0 {
			t.Fatalf("queued %+v", hn.queue.calls)
		}
	})
}

func TestSendHTTPErrors(t *testing.T) {
	hn, ids := sendHTTPSetup(t)
	over := make([]int64, maxBulkIDs+1)
	for i := range over {
		over[i] = int64(i + 1)
	}
	cases := []struct {
		name, body string
		status     int
		code       string
	}{
		{"empty", `{"ids":[],"email":"` + bob + `"}`, 400, "empty"},
		{"non-boolean link", `{"ids":[` + strconv.FormatInt(ids[0], 10) + `],"email":"` + bob + `","link":"yes"}`, 400, "empty"},
		{"too many ids", sendBody(bob, false, over...), 400, "too_many_ids"},
		{"invalid email", sendBody("nope", false, ids[0]), 400, "invalid_email"},
		{"self send", sendBody(alice, false, ids[0]), 400, "self_send"},
		{"not found", sendBody(bob, false, ids[0]+1000), 404, "not_found"},
		{"unknown recipient", sendBody("ghost@example.test", false, ids[0]), 404, "unknown_recipient"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			hn.wantSendError(hn.postSend(c.body), c.status, c.code)
		})
	}
	t.Run("not owned by the sender", func(t *testing.T) {
		d := hn.create(bob, sam)
		hn.share(bob, d.ID, alice)
		hn.wantSendError(hn.postSend(sendBody(bob, false, d.ID)), 400, "not_owned")
	})
	hn.nothingSent()
	if len(hn.queue.calls) != 0 {
		t.Fatalf("a refused send queued %+v", hn.queue.calls)
	}
}

func TestSendHTTPStoreFailureIs500AndLogsOnce(t *testing.T) {
	hn, ids := sendHTTPSetup(t)
	hn.store.failInsertSendBatch = errBoom
	hn.wantSendError(hn.postSend(sendBody(bob, false, ids[0])), 500, "internal")
	if n := strings.Count(hn.logs.String(), "level=ERROR"); n != 1 {
		t.Fatalf("%d error lines, want 1: %s", n, hn.logs.String())
	}
	if !strings.Contains(hn.logs.String(), "send copies") {
		t.Errorf("failure not logged with its step: %s", hn.logs.String())
	}
	hn.nothingSent()
	if len(hn.queue.calls) != 0 {
		t.Fatalf("a failed send queued %+v", hn.queue.calls)
	}
}

func TestSendHTTPCaps(t *testing.T) {
	hn, ids := sendHTTPSetup(t)
	recips := []string{bob, carol, dan, "erin@example.test"}
	for _, r := range recips {
		hn.viewerOf(r)
	}
	hn.viewerOf("frank@example.test")
	for _, r := range recips {
		for i := 0; i < maxPendingPerPair; i++ {
			if rec := hn.postSend(sendBody(r, false, ids[0])); rec.Code != 201 {
				t.Fatalf("send %d to %s = %d %q", i, r, rec.Code, rec.Body.String())
			}
		}
	}
	hn.wantSendError(hn.postSend(sendBody(bob, false, ids[0])), 409, "too_many_pending_pair")
	hn.wantSendError(hn.postSend(sendBody("frank@example.test", false, ids[0])), 409, "too_many_pending")
}

func TestSendHTTPRateLimit(t *testing.T) {
	hn, ids := sendHTTPSetup(t)
	now := time.Unix(1_800_000_000, 0)
	hn.srv.Now = func() time.Time { return now }
	for i := 0; i < sendCopiesLimit; i++ {
		if rec := hn.postSend(sendBody(bob, false, ids[0])); rec.Code != 201 && rec.Code != 409 { // later ones meet the pair cap
			t.Fatalf("send %d = %d %q, want 201 or 409", i+1, rec.Code, rec.Body.String())
		}
	}
	rec := hn.postSend(sendBody(bob, false, ids[0]))
	hn.wantSendError(rec, 429, "rate_limited")
	if n, err := strconv.Atoi(rec.Header().Get("Retry-After")); err != nil || n < 1 {
		t.Fatalf("Retry-After = %q", rec.Header().Get("Retry-After"))
	}
}

func TestSendHTTPBodyCap(t *testing.T) {
	hn, ids := sendHTTPSetup(t)
	big := `{"x":"` + strings.Repeat("p", 16384) + `"}`
	hn.wantSendError(hn.postSend(big), 413, "too_large")
	mid := sendBody(bob, false, ids[0]) + strings.Repeat(" ", 5000)
	if rec := hn.postSend(mid); rec.Code != 201 {
		t.Fatalf("5000-byte valid body = %d %q, want 201", rec.Code, rec.Body.String())
	}
}

func TestSendHTTPSignedOut(t *testing.T) {
	hn, ids := sendHTTPSetup(t)
	rec := hn.do(req{method: "POST", path: "/api/birthdays/send", body: sendBody(bob, false, ids[0]), json: true, noAuth: true})
	if rec.Code != 401 {
		t.Fatalf("signed out = %d, want 401", rec.Code)
	}
	hn.nothingSent()
}

func TestSendHTTPOutcomeLog(t *testing.T) {
	hn, ids := sendHTTPSetup(t)
	hn.postSend(sendBody(bob, true, ids[0], ids[1]))
	hn.postSend(sendBody(alice, false, ids[0]))
	logs := hn.logs.String()
	for _, want := range []string{"send copies", "code=ok", "created=2", "skipped=0", "link=true", "code=self_send"} {
		if !strings.Contains(logs, want) {
			t.Errorf("log lacks %q: %s", want, logs)
		}
	}
	if strings.Contains(logs, bob) || strings.Contains(logs, alice) {
		t.Errorf("log carries an email: %s", logs)
	}
}

func TestWriteSendResultUnknownCode(t *testing.T) {
	hn := newHarness(t)
	rec := httptest.NewRecorder()
	hn.srv.writeSendResult(rec, sendResult{code: "brand_new_code"})
	if rec.Code != 500 {
		t.Fatalf("status %d", rec.Code)
	}
	if got := strings.TrimSpace(rec.Body.String()); got != `{"error":"internal"}` {
		t.Fatalf("body %q", got)
	}
	if strings.Contains(rec.Body.String(), "brand_new_code") {
		t.Fatalf("crafted code leaked: %s", rec.Body.String())
	}
}
