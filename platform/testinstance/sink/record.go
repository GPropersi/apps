package main

import (
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"
)

const (
	// maxCellRunes caps one record cell.
	maxCellRunes = 200
	// maxRecordBytes is the size past which the oldest half of the record is dropped.
	maxRecordBytes = 1 << 20
)

// cell makes one value safe for a TSV record line: control characters (tab, newline, ESC and the rest) and invalid
// UTF-8 become spaces, the result is capped at maxCellRunes runes, and an empty value is "-".
func cell(s string) string {
	if s == "" {
		return "-"
	}
	var b strings.Builder
	n := 0
	for len(s) > 0 && n < maxCellRunes {
		r, size := utf8.DecodeRuneInString(s)
		s = s[size:]
		if r == utf8.RuneError || unicode.IsControl(r) || r == ' ' || r == ' ' {
			r = ' '
		}
		b.WriteRune(r)
		n++
	}
	return b.String()
}

// entry is one recorded request. Only these fields are ever written; headers are never recorded.
type entry struct {
	Method, Path   string
	Status         int
	AppID          string
	IdempotencyKey string
	Title, Body    string
}

// recorder appends TSV lines to one file: a single write per line under a mutex, and a trim of the oldest half when the
// file passes maxRecordBytes.
type recorder struct {
	mu   sync.Mutex
	path string
	now  func() time.Time
}

func newRecorder(path string) *recorder {
	return &recorder{path: path, now: time.Now}
}

func line(ts time.Time, e entry) []byte {
	cols := []string{
		ts.UTC().Format(time.RFC3339), cell(e.Method), cell(e.Path), fmt.Sprint(e.Status), cell(e.AppID),
		cell(e.IdempotencyKey), cell(e.Title), cell(e.Body),
	}
	return []byte(strings.Join(cols, "\t") + "\n")
}

// add writes one line for e and trims the file when it grew past the limit.
func (r *recorder) add(e entry) error {
	data := line(r.now(), e)
	r.mu.Lock()
	defer r.mu.Unlock()
	f, err := os.OpenFile(r.path, os.O_WRONLY|os.O_APPEND|os.O_CREATE, 0o644)
	if err != nil {
		return err
	}
	if _, err := f.Write(data); err != nil {
		_ = f.Close()
		return err
	}
	st, statErr := f.Stat()
	if err := f.Close(); err != nil {
		return err
	}
	if statErr != nil {
		return statErr
	}
	if st.Size() > maxRecordBytes {
		return r.trim()
	}
	return nil
}

// trim drops the oldest half of the file, keeping only whole lines (it cuts at the first newline at or after the
// midpoint). The replacement is a temp file renamed over the record, so a reader never sees a torn file.
func (r *recorder) trim() error {
	all, err := os.ReadFile(r.path)
	if err != nil {
		return err
	}
	keep := []byte{}
	if i := bytes.IndexByte(all[len(all)/2:], '\n'); i >= 0 {
		keep = all[len(all)/2+i+1:]
	}
	tmp, err := os.CreateTemp(filepath.Dir(r.path), filepath.Base(r.path)+".trim-*")
	if err != nil {
		return err
	}
	if _, err := tmp.Write(keep); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmp.Name())
		return err
	}
	if err := tmp.Chmod(0o644); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmp.Name())
		return err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmp.Name())
		return err
	}
	if err := os.Rename(tmp.Name(), r.path); err != nil {
		_ = os.Remove(tmp.Name())
		return err
	}
	return nil
}
