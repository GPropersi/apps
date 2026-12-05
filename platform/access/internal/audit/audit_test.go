package audit

import (
	"bufio"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestLockExcludesSecondLocker(t *testing.T) {
	p := filepath.Join(t.TempDir(), "access.lock")
	unlock, err := Lock(p, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	start := time.Now()
	if _, err := Lock(p, 300*time.Millisecond); !errors.Is(err, ErrBusy) {
		t.Fatalf("second Lock err = %v, want ErrBusy", err)
	}
	if d := time.Since(start); d < 250*time.Millisecond || d > 10*time.Second {
		t.Fatalf("waiter gave up after %v, want about 300ms", d)
	}
	unlock()
	unlock() // idempotent
	unlock2, err := Lock(p, 300*time.Millisecond)
	if err != nil {
		t.Fatalf("Lock after unlock: %v", err)
	}
	unlock2()
}

func TestFilesCreated0660UnderAnyUmask(t *testing.T) {
	// Not parallel: umask is process-wide.
	for _, um := range []int{0o077, 0o000} {
		dir := t.TempDir()
		lock := filepath.Join(dir, "access.lock")
		log := filepath.Join(dir, "audit.log")
		err := func() error {
			defer syscall.Umask(syscall.Umask(um))
			unlock, err := Lock(lock, time.Second)
			if err != nil {
				return err
			}
			unlock()
			return Append(log, Entry{Actor: "t", Action: "add", Result: "ok"})
		}()
		if err != nil {
			t.Fatal(err)
		}
		for _, p := range []string{lock, log} {
			fi, err := os.Stat(p)
			if err != nil {
				t.Fatal(err)
			}
			if fi.Mode().Perm() != 0o660 {
				t.Fatalf("umask %04o: %s mode %v, want 0660", um, p, fi.Mode().Perm())
			}
		}
	}
}

func TestAppendRoundTripAndNoLineInjection(t *testing.T) {
	p := filepath.Join(t.TempDir(), "audit.log")
	hostile := "a@example.test\n{\"result\":\"ok\"}"
	for _, em := range []string{"x@example.test", hostile} {
		if err := Append(p, Entry{Actor: "cli:u", Action: "add", Email: em, Before: 1, After: 2, Result: "ok", Detail: "d"}); err != nil {
			t.Fatal(err)
		}
	}
	f, err := os.Open(p)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	var got []Entry
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		var e Entry
		if err := json.Unmarshal(sc.Bytes(), &e); err != nil {
			t.Fatalf("line %q is not JSON: %v", sc.Text(), err)
		}
		got = append(got, e)
	}
	if len(got) != 2 {
		t.Fatalf("got %d lines, want 2", len(got))
	}
	if got[0].Email != "x@example.test" || got[0].Before != 1 || got[0].After != 2 || got[0].Time == "" {
		t.Fatalf("round trip mismatch: %+v", got[0])
	}
	if got[1].Email != hostile {
		t.Fatalf("hostile email not preserved verbatim")
	}
	if _, err := time.Parse(time.RFC3339, got[0].Time); err != nil {
		t.Fatalf("time not RFC3339: %v", err)
	}
}

// The "log never contains the token" property is the caller's duty (Detail is caller text); it is asserted in the
// membership.Apply tests. Here: the exact JSON key set of the contract, with zero counts still emitted.
func TestAppendJSONKeys(t *testing.T) {
	p := filepath.Join(t.TempDir(), "audit.log")
	if err := Append(p, Entry{Actor: "a", Action: "rm", Result: "noop"}); err != nil {
		t.Fatal(err)
	}
	b, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	var m map[string]any
	if err := json.Unmarshal(b, &m); err != nil {
		t.Fatal(err)
	}
	want := "action actor after before detail email result time"
	var keys []string
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	if got := strings.Join(keys, " "); got != want {
		t.Fatalf("keys = %q, want %q", got, want)
	}
}

func TestSymlinkRefused(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "target")
	if err := os.WriteFile(target, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(dir, "link")
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
	if _, err := Lock(link, 200*time.Millisecond); err == nil {
		t.Fatal("Lock followed a symlink")
	}
	if err := Append(link, Entry{Actor: "a"}); err == nil {
		t.Fatal("Append followed a symlink")
	}
}

func TestLockSurvivesReplacedLockFile(t *testing.T) {
	p := filepath.Join(t.TempDir(), "access.lock")
	unlock, err := Lock(p, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer unlock()
	// A group member swaps the lock file; a new locker must lock the new inode and so still exclude a third.
	if err := os.Remove(p); err != nil {
		t.Fatal(err)
	}
	unlock2, err := Lock(p, 300*time.Millisecond)
	if err != nil {
		t.Fatalf("lock of replacement file: %v", err)
	}
	defer unlock2()
	if _, err := Lock(p, 300*time.Millisecond); !errors.Is(err, ErrBusy) {
		t.Fatalf("third locker err = %v, want ErrBusy", err)
	}
}
