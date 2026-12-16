package main

import (
	"bytes"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"unicode/utf8"
)

func newTestSink(t *testing.T) (*httptest.Server, string, *bytes.Buffer) {
	t.Helper()
	record := filepath.Join(t.TempDir(), "app-test.tsv")
	logs := &bytes.Buffer{}
	srv := httptest.NewServer(newSink(newRecorder(record), slog.New(slog.NewTextHandler(&syncWriter{w: logs}, nil))))
	t.Cleanup(srv.Close)
	return srv, record, logs
}

type syncWriter struct {
	mu sync.Mutex
	w  io.Writer
}

func (s *syncWriter) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.w.Write(p)
}

func lines(t *testing.T, path string) []string {
	t.Helper()
	b, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		t.Fatal(err)
	}
	s := string(b)
	if s == "" {
		return nil
	}
	if !strings.HasSuffix(s, "\n") {
		t.Fatalf("record does not end in a newline")
	}
	return strings.Split(strings.TrimSuffix(s, "\n"), "\n")
}

func post(t *testing.T, url, body string) (int, string) {
	t.Helper()
	resp, err := http.Post(url, "application/json", strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = resp.Body.Close() }()
	b, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, string(b)
}

func TestDuplicateIdempotencyKey(t *testing.T) {
	srv, _, _ := newTestSink(t)
	body := `{"app_id":"apps_x","idempotency_key":"k1","display":{"title":"t","body":"b"}}`
	_, first := post(t, srv.URL+"/v1/messages", body)
	_, second := post(t, srv.URL+"/v1/messages", body)
	if !strings.Contains(first, `"duplicate":false`) || !strings.Contains(first, `"message_id":"sink-1"`) {
		t.Fatalf("first answer: %s", first)
	}
	if !strings.Contains(second, `"duplicate":true`) {
		t.Fatalf("second answer: %s", second)
	}
}

func TestSanitisedAndCappedCells(t *testing.T) {
	srv, record, _ := newTestSink(t)
	title := "a\tb\nc\x1bd" + strings.Repeat("é", 300)
	post(t, srv.URL+"/v1/messages", `{"app_id":"apps_x","idempotency_key":"k","display":{"title":`+jsonString(title)+`,"body":"b"}}`)
	got := lines(t, record)
	if len(got) != 1 {
		t.Fatalf("want 1 line, got %d", len(got))
	}
	cols := strings.Split(got[0], "\t")
	if len(cols) != 8 {
		t.Fatalf("want 8 columns, got %d: %q", len(cols), got[0])
	}
	if !strings.HasPrefix(cols[6], "a b c d") {
		t.Fatalf("title not sanitised: %q", cols[6])
	}
	if n := utf8.RuneCountInString(cols[6]); n != 200 {
		t.Fatalf("title runes = %d, want 200", n)
	}
	if strings.ContainsRune(got[0], 0x1b) {
		t.Fatal("ESC survived in the record")
	}
}

func jsonString(s string) string {
	var b strings.Builder
	b.WriteByte('"')
	for _, r := range s {
		switch {
		case r == '\t':
			b.WriteString(`\t`)
		case r == '\n':
			b.WriteString(`\n`)
		case r < 0x20:
			b.WriteString(`\u00`)
			b.WriteString(string("0123456789abcdef"[r>>4]))
			b.WriteString(string("0123456789abcdef"[r&0xf]))
		default:
			b.WriteRune(r)
		}
	}
	b.WriteByte('"')
	return b.String()
}

func TestEmptyCellsAreDash(t *testing.T) {
	srv, record, _ := newTestSink(t)
	post(t, srv.URL+"/v1/apps/apps_x/ntfy-publisher", `{}`)
	got := lines(t, record)
	if len(got) != 1 {
		t.Fatalf("want 1 line, got %d", len(got))
	}
	cols := strings.Split(got[0], "\t")
	if len(cols) != 8 || cols[4] != "apps_x" || cols[5] != "-" || cols[6] != "-" || cols[7] != "-" {
		t.Fatalf("unexpected line %q", got[0])
	}
}

func TestOversizeBodyIs413AndRecorded(t *testing.T) {
	srv, record, _ := newTestSink(t)
	status, _ := post(t, srv.URL+"/v1/messages", strings.Repeat("x", maxBodyBytes+1))
	if status != http.StatusRequestEntityTooLarge {
		t.Fatalf("status = %d, want 413", status)
	}
	got := lines(t, record)
	if len(got) != 1 || !strings.Contains(got[0], "\t413\t") {
		t.Fatalf("record = %q", got)
	}
	status, _ = post(t, srv.URL+"/v1/apps/apps_x/ntfy-publisher", strings.Repeat("x", maxBodyBytes))
	if status != http.StatusOK {
		t.Fatalf("a body of exactly the limit: status = %d, want 200", status)
	}
}

func TestUnknownIs404AndHealthzNotRecorded(t *testing.T) {
	srv, record, _ := newTestSink(t)
	status, body := post(t, srv.URL+"/v1/nope", `{}`)
	if status != http.StatusNotFound || body != `{"error":"not found"}` {
		t.Fatalf("answer = %d %s", status, body)
	}
	resp, err := http.Get(srv.URL + "/healthz")
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("healthz = %d", resp.StatusCode)
	}
	got := lines(t, record)
	if len(got) != 1 || !strings.Contains(got[0], "\t404\t") {
		t.Fatalf("record = %q", got)
	}
}

func TestConcurrentRequestsWriteWholeLines(t *testing.T) {
	srv, record, _ := newTestSink(t)
	const n = 60
	var wg sync.WaitGroup
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			post(t, srv.URL+"/v1/messages", `{"app_id":"apps_x","idempotency_key":"k","display":{"title":"title","body":"body"}}`)
		}()
	}
	wg.Wait()
	got := lines(t, record)
	if len(got) != n {
		t.Fatalf("want %d lines, got %d", n, len(got))
	}
	for _, l := range got {
		if len(strings.Split(l, "\t")) != 8 {
			t.Fatalf("torn line %q", l)
		}
	}
}

func TestTrimKeepsNewestHalfLineAligned(t *testing.T) {
	record := filepath.Join(t.TempDir(), "r.tsv")
	rec := newRecorder(record)
	e := entry{Method: "POST", Path: "/v1/messages", Status: 200, AppID: "a", IdempotencyKey: "k", Title: strings.Repeat("t", 150), Body: strings.Repeat("b", 150)}
	var size int64
	trimmed := false
	for !trimmed {
		if err := rec.add(e); err != nil {
			t.Fatal(err)
		}
		st, err := os.Stat(record)
		if err != nil {
			t.Fatal(err)
		}
		if st.Size() < size {
			trimmed = true
			// size is the pre-write size: the trim ran on a file of size plus the new line, past the limit, and kept
			// at most half of it.
			if size > maxRecordBytes {
				t.Fatalf("the record grew to %d before the trim", size)
			}
			if st.Size() > (size+int64(len(line(rec.now(), e))))/2 {
				t.Fatalf("trimmed size %d is more than half of %d", st.Size(), size)
			}
		}
		size = st.Size()
	}
	for _, l := range lines(t, record) {
		if len(strings.Split(l, "\t")) != 8 {
			t.Fatalf("trim cut a line: %q", l)
		}
	}
	// A trim leaves no temp files behind.
	entries, _ := os.ReadDir(filepath.Dir(record))
	if len(entries) != 1 {
		t.Fatalf("directory holds %d files, want 1", len(entries))
	}
}
