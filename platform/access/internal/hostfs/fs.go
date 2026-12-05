// Package hostfs reads and validates the host files the access tools depend on (token dir, state dir, group) through
// an injectable FS, so owner/gid/euid checks are testable without root.
package hostfs

import (
	"bufio"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"strconv"
	"strings"
	"syscall"
)

// MaxFileBytes caps every ReadFile: the host files are tiny, anything bigger is wrong.
const MaxFileBytes = 4096

// Info is the part of a Lstat result the checks need.
type Info struct {
	Mode fs.FileMode // type bits (ModeDir, ModeSymlink), setgid and permission bits
	UID  int
	GID  int
}

// Group is one /etc/group entry.
type Group struct {
	Name    string
	GID     int
	Members []string
}

// FS is every host interaction of this package.
type FS interface {
	Lstat(path string) (Info, error)
	// ReadFile reads at most MaxFileBytes and errors on anything larger.
	ReadFile(path string) ([]byte, error)
	MkdirAll(path string, perm fs.FileMode) error
	Chown(path string, uid, gid int) error
	Chmod(path string, mode fs.FileMode) error
	OpenFile(path string, flag int, perm fs.FileMode) (io.Closer, error)
	Geteuid() int
	// LookupGroup parses /etc/group; found is false when the name is absent.
	LookupGroup(name string) (g Group, found bool, err error)
	// PrimaryGIDs returns the primary gid of every /etc/passwd entry.
	PrimaryGIDs() ([]int, error)
}

// OSFS is the real FS. Root is a test-only path prefix (empty in production); the group and passwd files are read from
// GroupFile/PasswdFile (default /etc/group and /etc/passwd) without cgo.
type OSFS struct {
	Root       string
	GroupFile  string
	PasswdFile string
}

func (o OSFS) p(path string) string { return o.Root + path }

// Lstat never follows a symlink.
func (o OSFS) Lstat(path string) (Info, error) {
	fi, err := os.Lstat(o.p(path))
	if err != nil {
		return Info{}, err
	}
	info := Info{Mode: fi.Mode(), UID: -1, GID: -1}
	if st, ok := fi.Sys().(*syscall.Stat_t); ok {
		info.UID = int(st.Uid)
		info.GID = int(st.Gid)
	}
	return info, nil
}

// ReadFile refuses to follow a symlink and to read more than MaxFileBytes.
func (o OSFS) ReadFile(path string) ([]byte, error) {
	f, err := os.OpenFile(o.p(path), os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	if fi, err := f.Stat(); err != nil || !fi.Mode().IsRegular() {
		return nil, errors.New("not a regular file")
	}
	b, err := io.ReadAll(io.LimitReader(f, MaxFileBytes+1))
	if err != nil {
		return nil, err
	}
	if len(b) > MaxFileBytes {
		return nil, fmt.Errorf("larger than %d bytes", MaxFileBytes)
	}
	return b, nil
}

func (o OSFS) MkdirAll(path string, perm fs.FileMode) error { return os.MkdirAll(o.p(path), perm) }
func (o OSFS) Geteuid() int                                 { return os.Geteuid() }

// openNoFollow opens path O_NOFOLLOW (ELOOP on a symlink), non-blocking so a FIFO swapped in cannot hang us, and
// requires a regular file or directory. Chown and Chmod act on the fd, so a symlink swapped in after the caller's
// Lstat can never redirect root's chown/chmod.
func (o OSFS) openNoFollow(path string) (*os.File, error) {
	f, err := os.OpenFile(o.p(path), os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, err
	}
	fi, err := f.Stat()
	if err != nil {
		f.Close()
		return nil, err
	}
	if !fi.Mode().IsRegular() && !fi.IsDir() {
		f.Close()
		return nil, fmt.Errorf("%s is not a regular file or directory", path)
	}
	return f, nil
}

func (o OSFS) Chown(path string, uid, gid int) error {
	f, err := o.openNoFollow(path)
	if err != nil {
		return err
	}
	defer f.Close()
	return f.Chown(uid, gid)
}

func (o OSFS) Chmod(path string, mode fs.FileMode) error {
	f, err := o.openNoFollow(path)
	if err != nil {
		return err
	}
	defer f.Close()
	return f.Chmod(mode)
}

func (o OSFS) OpenFile(path string, flag int, perm fs.FileMode) (io.Closer, error) {
	return os.OpenFile(o.p(path), flag|syscall.O_NOFOLLOW, perm)
}

func (o OSFS) LookupGroup(name string) (Group, bool, error) {
	f, err := os.Open(o.p(orDefault(o.GroupFile, "/etc/group")))
	if err != nil {
		return Group{}, false, err
	}
	defer f.Close()
	return parseGroup(f, name)
}

func (o OSFS) PrimaryGIDs() ([]int, error) {
	f, err := os.Open(o.p(orDefault(o.PasswdFile, "/etc/passwd")))
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return parsePasswdGIDs(f)
}

func orDefault(v, d string) string {
	if v == "" {
		return d
	}
	return v
}

// parseGroup returns the first /etc/group entry named name. Malformed lines are skipped.
func parseGroup(r io.Reader, name string) (Group, bool, error) {
	sc := bufio.NewScanner(r)
	for sc.Scan() {
		parts := strings.Split(sc.Text(), ":")
		if len(parts) < 4 || parts[0] != name {
			continue
		}
		gid, err := strconv.Atoi(parts[2])
		if err != nil {
			return Group{}, false, fmt.Errorf("group %s has a malformed gid", name)
		}
		g := Group{Name: name, GID: gid}
		for _, m := range strings.Split(parts[3], ",") {
			if m = strings.TrimSpace(m); m != "" {
				g.Members = append(g.Members, m)
			}
		}
		return g, true, nil
	}
	return Group{}, false, sc.Err()
}

// parsePasswdGIDs returns the primary gid (field 4) of every well-formed /etc/passwd line.
func parsePasswdGIDs(r io.Reader) ([]int, error) {
	var out []int
	sc := bufio.NewScanner(r)
	for sc.Scan() {
		parts := strings.Split(sc.Text(), ":")
		if len(parts) < 4 {
			continue
		}
		if gid, err := strconv.Atoi(parts[3]); err == nil {
			out = append(out, gid)
		}
	}
	return out, sc.Err()
}

// ErrRefused wraps every refusal (missing, loose or malformed host state) so the CLI can map it to exit 3.
var ErrRefused = errors.New("refused")

func refuse(format string, a ...any) error {
	return fmt.Errorf("%w: %s", ErrRefused, fmt.Sprintf(format, a...))
}
