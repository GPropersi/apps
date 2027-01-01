//go:build integration

package app

import (
	"bytes"
	"context"
	"encoding/csv"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// exportFor runs the export handler against the real database for a viewer and returns the parsed CSV (BOM removed).
func (e *lpEnv) exportFor(viewer string) [][]string {
	e.t.Helper()
	srv := &Server{Store: e.be, Tx: e.be, Queue: &fakeQueue{}, Jobs: http.NotFoundHandler(), Static: testStatic,
		Logger: slog.New(slog.NewTextHandler(io.Discard, nil)), Auth: fakeAuth.Middleware, EmailOf: fakeAuth.EmailOf}
	hr := httptest.NewRequest("GET", "/api/export.csv", nil)
	hr.Host = testHost
	hr.Header.Set("X-Test-Email", viewer)
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, hr)
	if rec.Code != 200 {
		e.t.Fatalf("export = %d %s", rec.Code, rec.Body.String())
	}
	body := rec.Body.Bytes()
	if !bytes.HasPrefix(body, []byte(csvBOM)) {
		e.t.Fatalf("export body lacks the BOM: %q", body[:10])
	}
	rows, err := csv.NewReader(bytes.NewReader(body[len(csvBOM):])).ReadAll()
	if err != nil {
		e.t.Fatalf("export is not valid CSV: %v", err)
	}
	return rows
}

func (e *lpEnv) rename(id int64, name string) {
	e.t.Helper()
	if _, err := e.pool.Exec(context.Background(), "UPDATE items SET name = $1 WHERE id = $2", name, id); err != nil {
		e.t.Fatalf("rename item: %v", err)
	}
}

func TestPGExportOwnRowsPagingAndFormulaSafety(t *testing.T) {
	e := newLP(t)
	const v, b = "v@t.test", "b@t.test"

	// A: shared, the names and notes each start with a formula trigger; b's rows must not appear.
	a := e.item("counts", "together", "none", 0, 0, v, b)
	e.rename(a, "=SUM(A1)")
	e.row(a, v, "2028-02-01", 2, "-minus")
	e.row(a, b, "2028-02-01", 5, "bnote")
	e.row(a, v, "2028-02-02", 0, "@at") // note-only
	e.row(a, v, "2028-02-03", 1, "\ttab")
	e.row(a, v, "2028-02-04", 1, "+plus")
	e.row(a, v, "2028-02-05", 1, "ordinary")

	// B: archived by the viewer; its row is still exported.
	arch := e.item("once", "each", "none", 0, 0)
	seedMember(t, e.pool, arch, v, 1, 0, true)
	e.rename(arch, "+Archived")
	e.row(arch, v, "2028-02-01", 1, "")

	// C: a note with a comma, a quote and a newline.
	c := e.item("once", "each", "none", 0, 0, v)
	e.rename(c, "Plain")
	const tricky = "a,b \"q\"\nline2"
	e.row(c, v, "2028-02-01", 1, tricky)

	// D: the viewer is not a member.
	d := e.item("once", "each", "none", 0, 0, b)
	e.rename(d, "Other")
	e.row(d, b, "2028-02-01", 1, "not-mine")

	// E and F: 1,201 counted rows in two items, one INSERT ... SELECT each, to cross the 500-row batches twice. The first
	// batch boundary falls inside Big1, and Big2 has EARLIER days than Big1, so only a tuple keyset compare keeps it.
	big1 := e.item("once", "each", "none", 0, 0, v)
	e.rename(big1, "Big1")
	big2 := e.item("once", "each", "none", 0, 0, v)
	e.rename(big2, "Big2")
	if _, err := e.pool.Exec(context.Background(),
		"INSERT INTO logs (item_id, email, day, count) SELECT $1, $2, date '2021-01-01' + g, 1 FROM generate_series(0, 599) AS g", big1, v); err != nil {
		t.Fatalf("seed big1: %v", err)
	}
	if _, err := e.pool.Exec(context.Background(),
		"INSERT INTO logs (item_id, email, day, count) SELECT $1, $2, date '2020-01-01' + g, 1 FROM generate_series(0, 600) AS g", big2, v); err != nil {
		t.Fatalf("seed big2: %v", err)
	}

	rows := e.exportFor(v)
	if strings.Join(rows[0], ",") != "item,day,count,note,logged_at" {
		t.Fatalf("header = %v", rows[0])
	}
	want := [][]string{
		{"'=SUM(A1)", "2028-02-01", "2", "'-minus"},
		{"'=SUM(A1)", "2028-02-02", "0", "'@at"},
		{"'=SUM(A1)", "2028-02-03", "1", "'\ttab"},
		{"'=SUM(A1)", "2028-02-04", "1", "'+plus"},
		{"'=SUM(A1)", "2028-02-05", "1", "ordinary"},
		{"'+Archived", "2028-02-01", "1", ""},
		{"Plain", "2028-02-01", "1", tricky},
	}
	if len(rows) != 1+len(want)+1201 {
		t.Fatalf("export has %d rows, want %d", len(rows)-1, len(want)+1201)
	}
	for i, w := range want {
		got := rows[1+i]
		if got[0] != w[0] || got[1] != w[1] || got[2] != w[2] || got[3] != w[3] {
			t.Errorf("row %d = %q, want %q", i, got[:4], w)
		}
		if _, err := time.Parse(time.RFC3339, got[4]); err != nil || !strings.HasSuffix(got[4], "Z") {
			t.Errorf("row %d logged_at = %q, want RFC 3339 UTC", i, got[4])
		}
	}
	for i := 0; i < 1201; i++ {
		got := rows[1+len(want)+i]
		name, start, n := "Big1", time.Date(2021, 1, 1, 0, 0, 0, 0, time.UTC), i
		if i >= 600 {
			name, start, n = "Big2", time.Date(2020, 1, 1, 0, 0, 0, 0, time.UTC), i-600
		}
		if wantDay := start.AddDate(0, 0, n).Format("2006-01-02"); got[0] != name || got[1] != wantDay || got[2] != "1" {
			t.Fatalf("big row %d = %q, want %s,%s,1", i, got[:3], name, wantDay)
		}
	}
	for _, r := range rows {
		if strings.Contains(strings.Join(r, ","), "bnote") || strings.Contains(r[3], "not-mine") {
			t.Fatalf("another member's row leaked: %v", r)
		}
	}
	bRows := e.exportFor(b) // b's own two rows (A and D)
	if len(bRows) != 1+2 {
		t.Fatalf("b exports %d rows, want 2", len(bRows)-1)
	}
	for i, w := range [][]string{{"'=SUM(A1)", "2028-02-01", "5", "bnote"}, {"Other", "2028-02-01", "1", "not-mine"}} {
		got := bRows[1+i]
		if got[0] != w[0] || got[1] != w[1] || got[2] != w[2] || got[3] != w[3] {
			t.Errorf("b row %d = %q, want %q", i, got[:4], w)
		}
	}
}
