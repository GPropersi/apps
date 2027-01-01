package app

import (
	"bytes"
	"encoding/csv"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgtype"

	"github.com/gpropersi/apps/apps/done/internal/app/db"
)

const (
	csvBOM    = "\xef\xbb\xbf"
	csvHeader = "item,day,count,note,logged_at\n"
)

// countingWriter is a ResponseWriter that records the bytes present at each flush and every write deadline, and can be
// told to fail a numbered Write call, every flush or every deadline call.
type countingWriter struct {
	hdr        http.Header
	code       int
	buf        bytes.Buffer
	writes     int
	flushAt    []int
	deadlines  []time.Time
	failWrite  int // the 1-based Write call that fails; 0 means none
	failFlush  error
	failDeadln error
}

func newCountingWriter() *countingWriter { return &countingWriter{hdr: http.Header{}} }

func (c *countingWriter) Header() http.Header { return c.hdr }

func (c *countingWriter) WriteHeader(code int) {
	if c.code == 0 {
		c.code = code
	}
}

func (c *countingWriter) Write(p []byte) (int, error) {
	c.writes++
	if c.failWrite != 0 && c.writes == c.failWrite {
		return 0, errBoom
	}
	if c.code == 0 {
		c.code = http.StatusOK
	}
	return c.buf.Write(p)
}

func (c *countingWriter) Flush() { _ = c.FlushError() }

func (c *countingWriter) FlushError() error {
	if c.failFlush != nil {
		return c.failFlush
	}
	c.flushAt = append(c.flushAt, c.buf.Len())
	return nil
}

func (c *countingWriter) SetWriteDeadline(t time.Time) error {
	if c.failDeadln != nil {
		return c.failDeadln
	}
	c.deadlines = append(c.deadlines, t)
	return nil
}

// plainWriter is a ResponseWriter with no SetWriteDeadline, like a server that cannot move deadlines.
type plainWriter struct{ c *countingWriter }

func (p plainWriter) Header() http.Header         { return p.c.Header() }
func (p plainWriter) WriteHeader(code int)        { p.c.WriteHeader(code) }
func (p plainWriter) Write(b []byte) (int, error) { return p.c.Write(b) }
func (p plainWriter) Flush()                      { p.c.Flush() }

// serveExport sends GET /api/export.csv through the full router into w and reports whether the handler aborted the
// response with http.ErrAbortHandler.
func serveExport(t *testing.T, hn *harness, w http.ResponseWriter, email string, header map[string]string) (aborted bool) {
	t.Helper()
	hr := httptest.NewRequest("GET", "/api/export.csv", nil)
	hr.Host = testHost
	hr.Header.Set("X-Test-Email", email)
	for k, v := range header {
		hr.Header.Set(k, v)
	}
	defer func() {
		if p := recover(); p != nil {
			if p != http.ErrAbortHandler {
				panic(p)
			}
			aborted = true
		}
	}()
	hn.h.ServeHTTP(w, hr)
	return false
}

// seedExportRows gives the viewer an item "Walk" with n counted rows on consecutive days from 2020-01-01.
func seedExportRows(hn *harness, n int) {
	seedViewerItem(hn.store, 1, "Walk", testEmail, 0, false)
	start := time.Date(2020, 1, 1, 0, 0, 0, 0, time.UTC)
	for i := 0; i < n; i++ {
		hn.store.seedLog(db.Log{ItemID: 1, Email: testEmail, Day: pgtype.Date{Time: start.AddDate(0, 0, i), Valid: true}, Count: 1,
			LoggedAt: pgtype.Timestamptz{Time: start, Valid: true}})
	}
}

func TestCSVSafeTable(t *testing.T) {
	for in, want := range map[string]string{
		"=1+1": "'=1+1", "+1": "'+1", "-1": "'-1", "@x": "'@x", "\tx": "'\tx", "\rx": "'\rx",
		"": "", "plain": "plain", "a=b": "a=b", "'=x": "'=x", " =x": " =x", "emoji \U0001F600": "emoji \U0001F600",
	} {
		if got := csvSafe(in); got != want {
			t.Errorf("csvSafe(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestExportStreamsEveryRowInBatches(t *testing.T) {
	hn := newHarness(t)
	seedExportRows(hn, 1201)
	var flushesAtQuery []int
	var params []db.ListExportLogsParams
	cw := newCountingWriter()
	hn.store.onListExportLogs = func(_ int, arg db.ListExportLogsParams) {
		flushesAtQuery = append(flushesAtQuery, len(cw.flushAt))
		params = append(params, arg)
	}
	start := time.Now()
	if serveExport(t, hn, cw, testEmail, nil) {
		t.Fatal("export aborted")
	}
	if cw.code != 200 {
		t.Fatalf("status = %d, want 200", cw.code)
	}
	if len(cw.flushAt) != 3 {
		t.Fatalf("flushes = %d, want 3 (500 + 500 + 201 rows)", len(cw.flushAt))
	}
	body := cw.buf.String()
	if !strings.HasPrefix(body, csvBOM+csvHeader) {
		t.Fatalf("body starts %q, want BOM and header", body[:40])
	}
	first := body[:cw.flushAt[0]]
	if strings.Count(first, "\n") != 501 {
		t.Errorf("first flush holds %d lines, want the header and 500 rows", strings.Count(first, "\n"))
	}
	rows, err := csv.NewReader(strings.NewReader(strings.TrimPrefix(body, csvBOM))).ReadAll()
	if err != nil || len(rows) != 1202 {
		t.Fatalf("csv rows = %d, %v; want header + 1201", len(rows), err)
	}
	for i, r := range rows[1:] {
		want := time.Date(2020, 1, 1, 0, 0, 0, 0, time.UTC).AddDate(0, 0, i).Format("2006-01-02")
		if r[0] != "Walk" || r[1] != want || r[2] != "1" || r[3] != "" || r[4] != "2020-01-01T00:00:00Z" {
			t.Fatalf("row %d = %v, want Walk,%s,1,,2020-01-01T00:00:00Z", i, r, want)
		}
	}
	if fmt.Sprint(flushesAtQuery) != "[0 1 2]" {
		t.Errorf("flushes completed when each batch was queried = %v, want [0 1 2]", flushesAtQuery)
	}
	if len(cw.deadlines) != 3 {
		t.Fatalf("deadline moves = %d, want once per batch (3)", len(cw.deadlines))
	}
	for _, d := range cw.deadlines {
		if d.IsZero() || !d.After(start) {
			t.Errorf("deadline %v is not later than the request start %v", d, start)
		}
	}
	if len(params) != 3 {
		t.Fatalf("ListExportLogs calls = %d, want 3", len(params))
	}
	day0 := time.Date(2020, 1, 1, 0, 0, 0, 0, time.UTC)
	for i, p := range params {
		if p.MaxRows != 500 {
			t.Errorf("call %d MaxRows = %d, want 500", i+1, p.MaxRows)
		}
		if i == 0 {
			continue
		}
		// The cursor is the last row of the previous batch: item 1, day index 500*i-1.
		if wantDay := day0.AddDate(0, 0, 500*i-1); p.AfterItemID != 1 || !p.AfterDay.Time.Equal(wantDay) {
			t.Errorf("call %d cursor = item %d day %v, want item 1 day %v", i+1, p.AfterItemID, p.AfterDay.Time, wantDay)
		}
	}
}

func TestExportExactBatchMultipleDoesNoExtraFlush(t *testing.T) {
	for name, c := range map[string]struct{ rows, flushes, calls int }{
		"500 rows":  {500, 1, 2},
		"1000 rows": {1000, 2, 3},
	} {
		t.Run(name, func(t *testing.T) {
			hn := newHarness(t)
			seedExportRows(hn, c.rows)
			cw := newCountingWriter()
			if serveExport(t, hn, cw, testEmail, nil) {
				t.Fatal("export aborted")
			}
			if len(cw.flushAt) != c.flushes || len(cw.deadlines) != c.flushes {
				t.Errorf("flushes = %d, deadlines = %d, want %d each (the trailing empty query must not flush)", len(cw.flushAt), len(cw.deadlines), c.flushes)
			}
			if hn.store.exportCalls != c.calls {
				t.Errorf("ListExportLogs calls = %d, want %d", hn.store.exportCalls, c.calls)
			}
			if n := strings.Count(cw.buf.String(), "\n"); n != c.rows+1 {
				t.Errorf("lines = %d, want the header and %d rows", n, c.rows)
			}
		})
	}
}

func TestExportKeysetCrossesItemsWithEarlierDaysInTheSecond(t *testing.T) {
	hn := newHarness(t)
	seedViewerItem(hn.store, 1, "A", testEmail, 0, false)
	seedViewerItem(hn.store, 2, "B", testEmail, 1, false)
	late := time.Date(2021, 1, 1, 0, 0, 0, 0, time.UTC)
	early := time.Date(2020, 1, 1, 0, 0, 0, 0, time.UTC)
	for i := 0; i < 600; i++ {
		hn.store.seedLog(db.Log{ItemID: 1, Email: testEmail, Day: pgtype.Date{Time: late.AddDate(0, 0, i), Valid: true}, Count: 1})
		hn.store.seedLog(db.Log{ItemID: 2, Email: testEmail, Day: pgtype.Date{Time: early.AddDate(0, 0, i), Valid: true}, Count: 1})
	}
	cw := newCountingWriter()
	if serveExport(t, hn, cw, testEmail, nil) {
		t.Fatal("export aborted")
	}
	rows, err := csv.NewReader(strings.NewReader(strings.TrimPrefix(cw.buf.String(), csvBOM))).ReadAll()
	if err != nil || len(rows) != 1201 {
		t.Fatalf("csv rows = %d, %v; want header + 1200", len(rows), err)
	}
	for i, r := range rows[1:] {
		name, start, n := "A", late, i
		if i >= 600 {
			name, start, n = "B", early, i-600
		}
		if want := start.AddDate(0, 0, n).Format("2006-01-02"); r[0] != name || r[1] != want {
			t.Fatalf("row %d = %s %s, want %s %s", i, r[0], r[1], name, want)
		}
	}
}

func TestExportHeadersAndBOMForAViewerWithNoLogs(t *testing.T) {
	hn := laHarness(t) // the viewer's day is 2026-12-31 while the UTC date is 2027-01-01
	rec := hn.do(req{method: "GET", path: "/api/export.csv"})
	if rec.Code != 200 {
		t.Fatalf("status = %d %s", rec.Code, rec.Body.String())
	}
	if got := rec.Header().Get("Content-Type"); got != "text/csv; charset=utf-8" {
		t.Errorf("Content-Type = %q", got)
	}
	if got := rec.Header().Get("Content-Disposition"); got != `attachment; filename="done-export-2026-12-31.csv"` {
		t.Errorf("Content-Disposition = %q", got)
	}
	if got := rec.Header().Get("Cache-Control"); got != "no-store" {
		t.Errorf("Cache-Control = %q, want no-store", got)
	}
	if rec.Body.String() != csvBOM+csvHeader {
		t.Errorf("body = %q, want only the BOM and header row", rec.Body.String())
	}
}

func TestExportFirstBatchStoreErrorIs500WithNoCSV(t *testing.T) {
	hn := newHarness(t)
	hn.store.failListExportLogs = errBoom
	rec := hn.do(req{method: "GET", path: "/api/export.csv"})
	wantError(t, rec.Code, rec.Body.String(), "internal", rec)
	if rec.Code != 500 || strings.Contains(rec.Body.String(), "item,day") || strings.Contains(rec.Body.String(), csvBOM) {
		t.Errorf("first-batch failure = %d %q, want a plain 500 with no CSV bytes", rec.Code, rec.Body.String())
	}
	if rec.Header().Get("Content-Disposition") != "" || strings.HasPrefix(rec.Header().Get("Content-Type"), "text/csv") {
		t.Errorf("CSV headers were committed: %v", rec.Header())
	}
}

func TestExportViewerDayFailureIs500(t *testing.T) {
	hn := newHarness(t)
	hn.store.failGetUserSettings = errBoom
	rec := hn.do(req{method: "GET", path: "/api/export.csv"})
	wantError(t, rec.Code, rec.Body.String(), "internal", rec)
	if hn.store.exportCalls != 0 {
		t.Errorf("ListExportLogs was called %d times after the viewer day failed", hn.store.exportCalls)
	}
	if strings.HasPrefix(rec.Header().Get("Content-Type"), "text/csv") || rec.Header().Get("Content-Disposition") != "" {
		t.Errorf("CSV headers were set: %v", rec.Header())
	}
}

func TestExportUnauthenticatedCrossSiteIs401AndSpendsNoBudget(t *testing.T) {
	hn := homeHarness(t)
	seedExportRows(hn, 1)
	for i := 0; i < exportLimit+1; i++ {
		rec := hn.do(req{method: "GET", path: "/api/export.csv", noAuth: true, header: map[string]string{"Sec-Fetch-Site": "cross-site"}})
		if rec.Code != 401 {
			t.Fatalf("unauthenticated cross-site export = %d, want 401", rec.Code)
		}
	}
	if rec := hn.do(req{method: "GET", path: "/api/export.csv"}); rec.Code != 200 {
		t.Errorf("authenticated export after the 401s = %d, want 200", rec.Code)
	}
}

func TestExportLimitIsFivePerWindowAndChecksBeforeAnyRead(t *testing.T) {
	hn := homeHarness(t)
	seedExportRows(hn, 1)
	for i := 1; i <= exportLimit; i++ {
		if rec := hn.do(req{method: "GET", path: "/api/export.csv"}); rec.Code != 200 {
			t.Fatalf("export %d = %d, want 200", i, rec.Code)
		}
	}
	callsBefore := hn.store.exportCalls
	hn.store.failGetUserSettings = errBoom
	hn.store.failListExportLogs = errBoom
	rec := hn.do(req{method: "GET", path: "/api/export.csv"})
	wantError(t, rec.Code, rec.Body.String(), "rate_limited", rec)
	retry, err := strconv.Atoi(rec.Header().Get("Retry-After"))
	if rec.Code != 429 || err != nil || retry < 1 || retry > exportWindowMinutes*60 {
		t.Errorf("sixth export = %d Retry-After %q, want 429 with a positive integer <= %d", rec.Code, rec.Header().Get("Retry-After"), exportWindowMinutes*60)
	}
	if hn.store.exportCalls != callsBefore {
		t.Error("the limited request read the export query")
	}
	hn.store.failGetUserSettings, hn.store.failListExportLogs = nil, nil
	other := hn.do(req{method: "GET", path: "/api/export.csv", header: map[string]string{"X-Test-Email": otherEmail}})
	if other.Code != 200 {
		t.Errorf("a different viewer = %d, want 200", other.Code)
	}
}

func TestExportCrossSiteIs403AndSpendsNoBudget(t *testing.T) {
	hn := homeHarness(t)
	seedExportRows(hn, 1)
	for i := 0; i < exportLimit; i++ {
		rec := hn.do(req{method: "GET", path: "/api/export.csv", header: map[string]string{"Sec-Fetch-Site": "cross-site"}})
		wantError(t, rec.Code, rec.Body.String(), "cross_site", rec)
		if rec.Code != 403 {
			t.Fatalf("cross-site export = %d, want 403", rec.Code)
		}
	}
	for _, site := range []string{"", "same-origin", "same-site", "none", ""} {
		hdr := map[string]string{}
		if site != "" {
			hdr["Sec-Fetch-Site"] = site
		}
		if rec := hn.do(req{method: "GET", path: "/api/export.csv", header: hdr}); rec.Code != 200 {
			t.Errorf("Sec-Fetch-Site %q = %d, want 200", site, rec.Code)
		}
	}
}

func TestExportAbortsOnEveryMidStreamFailure(t *testing.T) {
	for name, c := range map[string]struct {
		setup func(*harness, *countingWriter)
		rows  int
		step  string // the abort step the log must name
		calls int    // ListExportLogs calls made when the abort happens
	}{
		// The store fails on the second page query: step "store".
		"second batch store error": {func(hn *harness, _ *countingWriter) {
			hn.store.failListExportLogs, hn.store.failExportFromCall = errBoom, 2
		}, 1201, "store", 2},
		// Write call 1 is the BOM; call 2 happens inside batch 1 when the csv writer's 4 KiB buffer fills, so it is the "csv" step.
		"mid-batch csv buffer write error": {func(_ *harness, cw *countingWriter) { cw.failWrite = 2 }, 1201, "csv", 1},
		// With 3 rows the csv buffer never fills: write call 2 is the batch's cw.Flush, so it is the "write" step.
		"batch flush write error": {func(_ *harness, cw *countingWriter) { cw.failWrite = 2 }, 3, "write", 1},
		"flush error":             {func(_ *harness, cw *countingWriter) { cw.failFlush = errBoom }, 1201, "flush", 1},
		"deadline error":          {func(_ *harness, cw *countingWriter) { cw.failDeadln = errBoom }, 1201, "deadline", 1},
	} {
		t.Run(name, func(t *testing.T) {
			hn := newHarnessLogged(t, nil)
			seedExportRows(hn, c.rows)
			cw := newCountingWriter()
			c.setup(hn, cw)
			if !serveExport(t, hn, cw, testEmail, nil) {
				t.Fatal("the handler ended cleanly, want http.ErrAbortHandler")
			}
			if hn.store.exportCalls != c.calls {
				t.Errorf("batches queried = %d, want %d (no further batch after the failure)", hn.store.exportCalls, c.calls)
			}
			log := hn.logs.String()
			if !strings.Contains(log, "export failed") || !strings.Contains(log, "step="+c.step+" ") {
				t.Errorf("log lacks export failed with step=%s: %s", c.step, log)
			}
		})
	}
}

func TestExportAbortLeavesAPartialBodyAndLogsNoPersonalText(t *testing.T) {
	hn := newHarnessLogged(t, nil)
	seedExportRows(hn, 1201)
	hn.store.seedLog(db.Log{ItemID: 1, Email: testEmail, Day: testDay("1999-12-31"), Count: 1,
		Note: pgtype.Text{String: "private-note-text", Valid: true}})
	hn.store.failListExportLogs, hn.store.failExportFromCall = errBoom, 2
	cw := newCountingWriter()
	if !serveExport(t, hn, cw, testEmail, nil) {
		t.Fatal("the handler ended cleanly, want http.ErrAbortHandler")
	}
	if !strings.Contains(cw.buf.String(), "private-note-text") {
		t.Fatal("the private note was not exported before the abort, so the no-leak check would be vacuous")
	}
	if cw.code != 200 || !strings.HasPrefix(cw.buf.String(), csvBOM+csvHeader) || strings.Count(cw.buf.String(), "\n") != 501 {
		t.Errorf("partial body has %d lines, want the header and the first 500 rows", strings.Count(cw.buf.String(), "\n"))
	}
	log := hn.logs.String()
	for _, want := range []string{"export failed", "err_class=", "rows=500"} {
		if !strings.Contains(log, want) {
			t.Errorf("log lacks %q: %s", want, log)
		}
	}
	for _, leak := range []string{testEmail, "private-note-text"} {
		if strings.Contains(log, leak) {
			t.Errorf("log leaks %q: %s", leak, log)
		}
	}
}

func TestExportCompletesWithoutSetWriteDeadline(t *testing.T) {
	hn := newHarness(t)
	seedExportRows(hn, 600)
	cw := newCountingWriter()
	if serveExport(t, hn, plainWriter{cw}, testEmail, nil) {
		t.Fatal("export aborted on a writer without SetWriteDeadline")
	}
	if n := strings.Count(cw.buf.String(), "\n"); n != 601 {
		t.Errorf("lines = %d, want the header and 600 rows", n)
	}
	if len(cw.flushAt) != 2 {
		t.Errorf("flushes = %d, want 2", len(cw.flushAt))
	}
}

func TestExportKeyedByItemThenDay(t *testing.T) {
	hn := newHarness(t)
	seedViewerItem(hn.store, 2, "B", testEmail, 0, false)
	seedViewerItem(hn.store, 1, "A", testEmail, 1, false)
	hn.store.seedLog(db.Log{ItemID: 2, Email: testEmail, Day: testDay("2020-01-01"), Count: 1})
	hn.store.seedLog(db.Log{ItemID: 1, Email: testEmail, Day: testDay("2020-01-02"), Count: 1})
	hn.store.seedLog(db.Log{ItemID: 1, Email: testEmail, Day: testDay("2020-01-01"), Count: 1})
	hn.store.seedLog(db.Log{ItemID: 1, Email: otherEmail, Day: testDay("2020-01-03"), Count: 1}) // another member's row
	rec := hn.do(req{method: "GET", path: "/api/export.csv"})
	rows, err := csv.NewReader(strings.NewReader(strings.TrimPrefix(rec.Body.String(), csvBOM))).ReadAll()
	if err != nil {
		t.Fatal(err)
	}
	var got []string
	for _, r := range rows[1:] {
		got = append(got, r[0]+r[1])
	}
	if strings.Join(got, " ") != "A2020-01-01 A2020-01-02 B2020-01-01" {
		t.Errorf("rows = %v, want the viewer's rows by item then day", got)
	}
}
