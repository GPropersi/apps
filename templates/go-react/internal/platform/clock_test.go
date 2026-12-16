package platform

import (
	"bytes"
	"context"
	"fmt"
	"log"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestClockFuncImplementsClock(t *testing.T) {
	want := time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)
	var c Clock = ClockFunc(func(context.Context) time.Time { return want })
	if !c.Now(context.Background()).Equal(want) {
		t.Fatal("ClockFunc did not return its time")
	}
}

func TestJobClockIsRealTimeWithoutAnInstant(t *testing.T) {
	d := time.Since(JobClock{}.Now(context.Background()))
	if d < 0 || d > time.Second {
		t.Fatalf("JobClock off real time by %v", d)
	}
}

func TestJobClockAdvancesFromTheInstant(t *testing.T) {
	at := time.Date(2026, 12, 15, 15, 0, 0, 0, time.UTC)
	ctx := withJobInstant(context.Background(), at)
	first := JobClock{}.Now(ctx)
	if d := first.Sub(at); d < 0 || d > time.Second {
		t.Fatalf("first reading %v off the instant", d)
	}
	time.Sleep(20 * time.Millisecond)
	if !(JobClock{}).Now(ctx).After(first) {
		t.Fatal("clock did not advance")
	}
}

func TestJobClockConcurrentUseIsRaceFree(t *testing.T) {
	ctx := withJobInstant(context.Background(), time.Now())
	var wg sync.WaitGroup
	for range 8 {
		wg.Add(1)
		go func() { defer wg.Done(); JobClock{}.Now(ctx) }()
	}
	wg.Wait()
}

const nowBodyFmt = `{"v":1,"run_id":"RUN1","job":"add-note","trigger":"manual","attempt":1,"payload":{},"now":%s}`

func nowBody(v string) string { return strings.Replace(nowBodyFmt, "%s", v, 1) }

// nowHandler returns a handler whose JobFunc records the JobClock reading, and the log lines.
func nowHandler(t *testing.T, testInstance bool) (http.Handler, *[]time.Time, *[]string) {
	t.Helper()
	var mu sync.Mutex
	var seen []time.Time
	var logs []string
	fn := func(ctx context.Context, _ JobRequest) error {
		mu.Lock()
		defer mu.Unlock()
		seen = append(seen, JobClock{}.Now(ctx))
		return nil
	}
	h, err := newJobsHandler([]byte(testSecret), map[string]JobFunc{"add-note": fn}, func(f string, a ...any) { logs = append(logs, fmt.Sprintf(f, a...)) }, testInstance)
	if err != nil {
		t.Fatal(err)
	}
	return h, &seen, &logs
}

func TestNowIsHonouredOnATestInstance(t *testing.T) {
	h, seen, _ := nowHandler(t, true)
	if w := call(h, http.MethodPost, "/_jobs/add-note", bearer, nowBody(`"2026-12-15T15:00:00Z"`)); w.Code != 200 {
		t.Fatalf("status %d", w.Code)
	}
	want := time.Date(2026, 12, 15, 15, 0, 0, 0, time.UTC)
	if len(*seen) != 1 || (*seen)[0].Sub(want) < 0 || (*seen)[0].Sub(want) > time.Second {
		t.Fatalf("seen %v, want near %v", *seen, want)
	}
}

func TestNowIsIgnoredAndLoggedOnAnOrdinaryInstance(t *testing.T) {
	h, seen, logs := nowHandler(t, false)
	if w := call(h, http.MethodPost, "/_jobs/add-note", bearer, nowBody(`"2026-12-15T15:00:00Z"`)); w.Code != 200 {
		t.Fatalf("status %d", w.Code)
	}
	if len(*seen) != 1 || time.Since((*seen)[0]) > time.Second || time.Since((*seen)[0]) < -time.Second {
		t.Fatalf("job did not see real time: %v", *seen)
	}
	n := 0
	for _, l := range *logs {
		if l == `jobs: now ignored, not a test instance run_id="RUN1"` {
			n++
		}
	}
	if n != 1 {
		t.Fatalf("want one ignore log line, logs %v", *logs)
	}
}

func TestBadNowIs400OnATestInstanceAndTheJobDoesNotRun(t *testing.T) {
	for _, bad := range []string{`"nope"`, `"2026-12-15T15:00:00+02:00"`, `"2026-12-15T15:00:00-00:00"`, `""`, `5`} {
		h, seen, _ := nowHandler(t, true)
		w := call(h, http.MethodPost, "/_jobs/add-note", bearer, nowBody(bad))
		if bad == `5` {
			// A non-string is a malformed body, also a 400.
			if w.Code != 400 || len(*seen) != 0 {
				t.Errorf("%s: status %d ran %d", bad, w.Code, len(*seen))
			}
			continue
		}
		if w.Code != 400 || strings.TrimSpace(w.Body.String()) != "bad now" || len(*seen) != 0 {
			t.Errorf("%s: status %d body %q ran %d", bad, w.Code, w.Body.String(), len(*seen))
		}
	}
}

func TestUnparsableNowIsIgnoredOnAnOrdinaryInstance(t *testing.T) {
	h, seen, _ := nowHandler(t, false)
	if w := call(h, http.MethodPost, "/_jobs/add-note", bearer, nowBody(`"nope"`)); w.Code != 200 || len(*seen) != 1 {
		t.Fatalf("status %d ran %d", w.Code, len(*seen))
	}
}

func TestAbsentAndNullNowBehaveAsToday(t *testing.T) {
	for _, ti := range []bool{true, false} {
		for name, body := range map[string]string{"absent": goodBody, "null": nowBody("null")} {
			h, seen, logs := nowHandler(t, ti)
			if w := call(h, http.MethodPost, "/_jobs/add-note", bearer, body); w.Code != 200 {
				t.Errorf("%s ti=%v: status %d", name, ti, w.Code)
			}
			if len(*seen) != 1 || time.Since((*seen)[0]) > time.Second {
				t.Errorf("%s ti=%v: not real time", name, ti)
			}
			for _, l := range *logs {
				if strings.Contains(l, "now ignored") {
					t.Errorf("%s ti=%v: logged ignore", name, ti)
				}
			}
		}
	}
}

func TestBadBearerWithBadNowStill401(t *testing.T) {
	for _, ti := range []bool{true, false} {
		h, seen, _ := nowHandler(t, ti)
		if w := call(h, http.MethodPost, "/_jobs/add-note", "Bearer nope", nowBody(`"nope"`)); w.Code != 401 || len(*seen) != 0 {
			t.Errorf("ti=%v: status %d", ti, w.Code)
		}
	}
}

// JobsHandler reads the real PLATFORM_TEST_INSTANCE env var: only the exact value "1" makes a test instance. Every
// other value (unset-like "", "0", "true", "yes") must run on real time and log that the now was ignored.
func TestEnvGateOnlyExactlyOneEnablesNow(t *testing.T) {
	for _, v := range []string{"", "0", "true", "yes"} {
		t.Run("value="+v, func(t *testing.T) {
			t.Setenv(TestInstanceEnv, v)
			var buf bytes.Buffer
			prev := log.Writer()
			log.SetOutput(&buf)
			defer log.SetOutput(prev)
			var seen []time.Time
			fn := func(ctx context.Context, _ JobRequest) error {
				seen = append(seen, JobClock{}.Now(ctx))
				return nil
			}
			h, err := JobsHandler([]byte(testSecret), map[string]JobFunc{"add-note": fn})
			if err != nil {
				t.Fatal(err)
			}
			if w := call(h, http.MethodPost, "/_jobs/add-note", bearer, nowBody(`"2026-12-15T15:00:00Z"`)); w.Code != 200 {
				t.Fatalf("status %d", w.Code)
			}
			if len(seen) != 1 || time.Since(seen[0]) > time.Second || time.Since(seen[0]) < -time.Second {
				t.Fatalf("the job did not see real time: %v", seen)
			}
			if !strings.Contains(buf.String(), "jobs: now ignored, not a test instance") {
				t.Fatalf("no 'now ignored' log line, got %q", buf.String())
			}
		})
	}
}

func TestEnqueueFromAnInstantCtxWritesNowAndPlainCtxWritesNone(t *testing.T) {
	at := time.Date(2026, 12, 15, 15, 0, 0, 0, time.UTC)
	f := &fakeRedis{}
	e := newTestEnqueuer(t, f)
	if _, err := e.Enqueue(withJobInstant(context.Background(), at), "add-note", nil); err != nil {
		t.Fatal(err)
	}
	if _, _, err := e.EnqueueUnique(withJobInstant(context.Background(), at), "add-note", "k", nil, time.Minute); err != nil {
		t.Fatal(err)
	}
	if _, err := e.Enqueue(context.Background(), "add-note", nil); err != nil {
		t.Fatal(err)
	}
	raws := f.pushed["myapp:jobs:queue"]
	if len(raws) != 3 {
		t.Fatalf("pushed %d", len(raws))
	}
	for _, raw := range raws[:2] {
		if !strings.Contains(raw, `"now":"2026-12-15T15:00:0`) {
			t.Errorf("no shifted now in %s", raw)
		}
	}
	if strings.Contains(raws[2], `"now"`) {
		t.Errorf("plain ctx wrote now: %s", raws[2])
	}
}
