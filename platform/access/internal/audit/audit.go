// Package audit holds the flock-based writer lock and the append-only JSON-lines audit log.
package audit

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"sync"
	"syscall"
	"time"
)

// ErrBusy means the lock could not be taken within the wait bound.
var ErrBusy = errors.New("busy: another access change holds the lock")

const (
	fileMode = os.FileMode(0o660)
	pollStep = 100 * time.Millisecond
)

// Entry is one audit line. Detail must never contain the token.
type Entry struct {
	Time   string `json:"time"`
	Actor  string `json:"actor"`
	Action string `json:"action"`
	Email  string `json:"email"`
	Before int    `json:"before"`
	After  int    `json:"after"`
	Result string `json:"result"`
	Detail string `json:"detail"`
}

// openOrCreate opens path with flag, creating it 0660 (explicit chmod, umask-independent) when absent. It never
// follows a symlink.
func openOrCreate(path string, flag int) (*os.File, error) {
	f, err := os.OpenFile(path, flag|os.O_CREATE|os.O_EXCL|syscall.O_NOFOLLOW, fileMode)
	if err == nil {
		if err := f.Chmod(fileMode); err != nil {
			f.Close()
			return nil, fmt.Errorf("chmod %s: %w", path, err)
		}
		return f, nil
	}
	if !errors.Is(err, os.ErrExist) {
		return nil, err
	}
	// O_NONBLOCK keeps a FIFO swapped in by a group member from hanging the open; regular files ignore it.
	f, err = os.OpenFile(path, flag|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, err
	}
	if fi, err := f.Stat(); err != nil || !fi.Mode().IsRegular() {
		f.Close()
		return nil, fmt.Errorf("%s is not a regular file", path)
	}
	return f, nil
}

// sameInode reports whether the open fd is still the file at path (the dir is group-writable, so a member could
// have replaced the lock file after we opened it).
func sameInode(f *os.File, path string) bool {
	a, err := f.Stat()
	if err != nil {
		return false
	}
	b, err := os.Lstat(path)
	return err == nil && os.SameFile(a, b)
}

// Lock takes an exclusive flock on path, polling every 100 ms for at most wait, then returns ErrBusy.
func Lock(path string, wait time.Duration) (unlock func(), err error) {
	deadline := time.Now().Add(wait)
	var f *os.File
	for {
		var err error
		f, err = openOrCreate(path, os.O_RDWR)
		if err != nil {
			return nil, fmt.Errorf("open lock %s: %w", path, err)
		}
		err = syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
		if err == nil {
			// Held; only valid if it is still the file at path, else we hold a stale inode and must retry.
			if sameInode(f, path) {
				break
			}
			_ = syscall.Flock(int(f.Fd()), syscall.LOCK_UN)
			f.Close()
			if !time.Now().Before(deadline) {
				return nil, ErrBusy
			}
			time.Sleep(pollStep)
			continue
		}
		f.Close()
		if !errors.Is(err, syscall.EWOULDBLOCK) && !errors.Is(err, syscall.EINTR) {
			return nil, fmt.Errorf("flock %s: %w", path, err)
		}
		if !time.Now().Before(deadline) {
			return nil, ErrBusy
		}
		time.Sleep(pollStep)
	}
	var once sync.Once
	return func() {
		once.Do(func() {
			_ = syscall.Flock(int(f.Fd()), syscall.LOCK_UN)
			_ = f.Close()
		})
	}, nil
}

// Append writes one JSON line with a single write(2) on an O_APPEND fd. An empty Time is filled with now (UTC).
func Append(path string, e Entry) error {
	if e.Time == "" {
		e.Time = time.Now().UTC().Format(time.RFC3339)
	}
	b, err := json.Marshal(e)
	if err != nil {
		return fmt.Errorf("marshal audit entry: %w", err)
	}
	b = append(b, '\n')
	f, err := openOrCreate(path, os.O_WRONLY|os.O_APPEND)
	if err != nil {
		return fmt.Errorf("open audit log %s: %w", path, err)
	}
	n, werr := f.Write(b)
	cerr := f.Close()
	switch {
	case werr != nil:
		return fmt.Errorf("write audit log %s: %w", path, werr)
	case n != len(b):
		return fmt.Errorf("write audit log %s: short write", path)
	case cerr != nil:
		return fmt.Errorf("close audit log %s: %w", path, cerr)
	}
	return nil
}
