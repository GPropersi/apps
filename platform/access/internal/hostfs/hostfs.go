package hostfs

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"regexp"
	"slices"
	"strings"

	"github.com/gpropersi/apps/platform/access/internal/cfgroup"
)

// Contract constants (shared with the README and the future portal).
const (
	AccessGID    = 64325
	GroupName    = "platform-access"
	TokenDir     = "/etc/platform/access-token"
	TokenFile    = TokenDir + "/token"
	GroupEnvFile = TokenDir + "/group.env"
	StateDir     = "/var/lib/platform/access"
	AuditFile    = StateDir + "/audit.log"
	LockFile     = StateDir + "/access.lock"

	tokenDirMode  = fs.ModeDir | 0o750
	tokenFileMode = fs.FileMode(0o640)
	stateDirMode  = fs.ModeDir | fs.ModeSetgid | 0o770
	stateFileMode = fs.FileMode(0o660)
	typeAndPerms  = fs.ModeType | fs.ModePerm | fs.ModeSetuid | fs.ModeSetgid | fs.ModeSticky

	howTo = "see the Access group section of platform/ingress/README.md for how to create it"
)

// forbiddenGIDs are the gids already used by other platform groups; AccessGID must never be one of them.
var forbiddenGIDs = map[int]bool{64321: true, 64322: true, 64323: true, 64324: true}

var (
	tokenRe = regexp.MustCompile(`^[A-Za-z0-9_-]{20,200}$`)
)

// Config is the validated host configuration. Token is a secret: never log or print it.
type Config struct {
	Token     string
	AccountID string
	GroupID   string
	// AdminGroupID is the optional admins group; empty when absent (or when LoadConfig ignored a bad line).
	AdminGroupID string
}

// Problem is one failed check, rendered as `FAIL <subject>: <reason>`.
type Problem struct {
	Subject string
	Reason  string
}

func (p Problem) String() string { return "FAIL " + p.Subject + ": " + p.Reason }

// checkNode returns "" when path exists with the exact type+mode, uid 0 (when rootOwned) and gid AccessGID.
func checkNode(f FS, path string, want fs.FileMode, rootOwned bool, missing string) string {
	info, err := f.Lstat(path)
	if errors.Is(err, fs.ErrNotExist) {
		return missing
	}
	if err != nil {
		return "cannot stat: " + err.Error()
	}
	if info.Mode&fs.ModeSymlink != 0 {
		return "is a symlink, refusing to follow it"
	}
	if got := info.Mode & typeAndPerms; got != want {
		return fmt.Sprintf("mode is %s, want %s", got, want)
	}
	if rootOwned && info.UID != 0 {
		return fmt.Sprintf("owner uid is %d, want 0", info.UID)
	}
	if info.GID != AccessGID {
		return fmt.Sprintf("gid is %d, want %d", info.GID, AccessGID)
	}
	return ""
}

// loadConfig validates the token dir and both files. Reasons never contain file content.
// hard holds the token-dir/file and required-key problems; soft holds only admin-line problems (reported
// only once the required keys parse; empty whenever hard is non-empty).
func loadConfig(f FS) (cfg Config, hard []Problem, soft []Problem) {
	var ps []Problem
	missing := "missing; " + howTo
	if r := checkNode(f, TokenDir, tokenDirMode, true, missing); r != "" {
		return Config{}, []Problem{{TokenDir, r + "; " + howTo}}, nil
	}
	tokenOK, envOK := true, true
	for _, n := range []string{TokenFile, GroupEnvFile} {
		if r := checkNode(f, n, tokenFileMode, true, missing); r != "" {
			ps = append(ps, Problem{n, r + "; " + howTo})
			if n == TokenFile {
				tokenOK = false
			} else {
				envOK = false
			}
		}
	}
	if tokenOK {
		b, err := f.ReadFile(TokenFile)
		tok := strings.TrimSuffix(string(b), "\n")
		switch {
		case err != nil:
			ps = append(ps, Problem{TokenFile, "cannot read: " + err.Error()})
		case !tokenRe.MatchString(tok):
			ps = append(ps, Problem{TokenFile, "must be one line of 20-200 characters from A-Z a-z 0-9 _ -; " + howTo})
		default:
			cfg.Token = tok
		}
	}
	if envOK {
		b, err := f.ReadFile(GroupEnvFile)
		if err != nil {
			ps = append(ps, Problem{GroupEnvFile, "cannot read: " + err.Error()})
		} else {
			h, sf := parseGroupEnv(string(b), &cfg)
			if h != "" {
				ps = append(ps, Problem{GroupEnvFile, h + "; " + howTo})
			}
			for _, r := range sf {
				soft = append(soft, Problem{GroupEnvFile, r + "; " + howTo})
			}
		}
	}
	if len(ps) > 0 {
		cfg.AdminGroupID, soft = "", nil
	}
	return cfg, ps, soft
}

// parseGroupEnv fills cfg from the KEY=value lines. Only the two required keys are hard-validated; every
// other line problem is soft (admin-line problems), returned separately. Reasons never echo file content.
func parseGroupEnv(s string, cfg *Config) (hard string, soft []string) {
	lines := strings.Split(strings.TrimSuffix(s, "\n"), "\n")
	var account, group, admin string
	var seenAccount, seenGroup, seenAdmin bool
	for i, l := range lines {
		switch {
		case strings.HasPrefix(l, "ACCESS_ACCOUNT_ID="):
			if seenAccount {
				return "duplicate ACCESS_ACCOUNT_ID", nil
			}
			seenAccount, account = true, strings.TrimPrefix(l, "ACCESS_ACCOUNT_ID=")
		case strings.HasPrefix(l, "ACCESS_GROUP_ID="):
			if seenGroup {
				return "duplicate ACCESS_GROUP_ID", nil
			}
			seenGroup, group = true, strings.TrimPrefix(l, "ACCESS_GROUP_ID=")
		case strings.HasPrefix(l, "ACCESS_ADMIN_GROUP_ID="):
			if seenAdmin {
				soft = append(soft, "duplicate ACCESS_ADMIN_GROUP_ID")
				continue
			}
			seenAdmin, admin = true, strings.TrimPrefix(l, "ACCESS_ADMIN_GROUP_ID=")
		default:
			soft = append(soft, fmt.Sprintf("unexpected line %d in group.env (only ACCESS_ACCOUNT_ID, ACCESS_GROUP_ID and optionally ACCESS_ADMIN_GROUP_ID are allowed)", i+1))
		}
	}
	switch {
	case !seenAccount:
		return "ACCESS_ACCOUNT_ID is missing", nil
	case !seenGroup:
		return "ACCESS_GROUP_ID is missing", nil
	case !cfgroup.ValidAccountID(account):
		return "ACCESS_ACCOUNT_ID must be 32 lowercase hex characters with no quotes or whitespace", nil
	case !cfgroup.ValidGroupID(group):
		return "ACCESS_GROUP_ID must be a lowercase UUID with no quotes or whitespace", nil
	}
	cfg.AccountID, cfg.GroupID = account, group
	if seenAdmin {
		switch {
		case !cfgroup.ValidGroupID(admin):
			soft = append(soft, "ACCESS_ADMIN_GROUP_ID must be a lowercase UUID with no quotes or whitespace")
		case admin == group:
			soft = append(soft, "ACCESS_ADMIN_GROUP_ID must differ from ACCESS_GROUP_ID")
		}
		if len(soft) == 0 {
			cfg.AdminGroupID = admin
		}
	}
	return "", soft
}

// LoadConfig returns the validated token and ids, or a refusal naming the first hard problem and how to fix it.
// Admin-line (soft) problems are ignored: AdminGroupID stays empty so the CLI keeps working.
func LoadConfig(f FS) (Config, error) {
	cfg, hard, _ := loadConfig(f)
	if len(hard) > 0 {
		return Config{}, refuse("%s: %s", hard[0].Subject, hard[0].Reason)
	}
	return cfg, nil
}

// LoadPortalConfig is LoadConfig plus the admin group id: it refuses on the first hard problem, then the
// first admin-line problem, then a missing ACCESS_ADMIN_GROUP_ID.
func LoadPortalConfig(f FS) (Config, error) {
	cfg, hard, soft := loadConfig(f)
	switch {
	case len(hard) > 0:
		return Config{}, refuse("%s: %s", hard[0].Subject, hard[0].Reason)
	case len(soft) > 0:
		return Config{}, refuse("%s: %s", soft[0].Subject, soft[0].Reason)
	case cfg.AdminGroupID == "":
		return Config{}, refuse("%s: ACCESS_ADMIN_GROUP_ID is missing; the admin portal needs it; %s", GroupEnvFile, howTo)
	}
	return cfg, nil
}

// groupProblems returns why the platform-access group is unusable (empty when fine).
func groupProblems(f FS) []string {
	var out []string
	g, found, err := f.LookupGroup(GroupName)
	switch {
	case err != nil:
		return append(out, "cannot read /etc/group: "+err.Error())
	case !found:
		return append(out, "group is missing; "+howTo)
	case g.GID != AccessGID:
		out = append(out, fmt.Sprintf("gid is %d, want %d", g.GID, AccessGID))
		return out
	}
	if len(g.Members) > 0 {
		out = append(out, "group has members, it must be memberless")
	}
	gids, err := f.PrimaryGIDs()
	if err != nil {
		return append(out, "cannot read /etc/passwd: "+err.Error())
	}
	if slices.Contains(gids, AccessGID) {
		out = append(out, fmt.Sprintf("gid %d is some account's primary group", AccessGID))
	}
	return out
}

// Check runs every read-only validation and returns one Problem per failure (nil when all is well).
func Check(f FS) []Problem {
	_, ps, soft := loadConfig(f)
	ps = append(ps, soft...)
	if r := checkNode(f, StateDir, stateDirMode, true, "missing; run init"); r != "" {
		ps = append(ps, Problem{StateDir, r})
	}
	for _, n := range []string{AuditFile, LockFile} {
		if r := checkNode(f, n, stateFileMode, true, "missing; run init"); r != "" {
			ps = append(ps, Problem{n, r})
		}
	}
	for _, r := range groupProblems(f) {
		ps = append(ps, Problem{"group " + GroupName, r})
	}
	return ps
}

// ensureOwned sets exact ownership and mode whatever the umask was at creation.
func ensureOwned(f FS, path string, mode fs.FileMode) error {
	if err := f.Chown(path, 0, AccessGID); err != nil {
		return fmt.Errorf("chown %s: %w", path, err)
	}
	if err := f.Chmod(path, mode&^fs.ModeType); err != nil {
		return fmt.Errorf("chmod %s: %w", path, err)
	}
	return nil
}

// EnsureStateDir creates or repairs the state dir and its files. It needs root and the platform-access group.
func EnsureStateDir(f FS) error {
	if f.Geteuid() != 0 {
		return refuse("init must run as root")
	}
	g, found, err := f.LookupGroup(GroupName)
	if err != nil {
		return fmt.Errorf("reading /etc/group: %w", err)
	}
	if !found || g.GID != AccessGID {
		return refuse("group %s with gid %d must exist; %s", GroupName, AccessGID, howTo)
	}
	info, err := f.Lstat(StateDir)
	switch {
	case errors.Is(err, fs.ErrNotExist):
		if err := f.MkdirAll(StateDir, 0o700); err != nil {
			return fmt.Errorf("mkdir %s: %w", StateDir, err)
		}
	case err != nil:
		return fmt.Errorf("stat %s: %w", StateDir, err)
	case info.Mode&fs.ModeSymlink != 0 || !info.Mode.IsDir():
		return refuse("%s exists and is not a plain directory; remove it by hand", StateDir)
	}
	if err := ensureOwned(f, StateDir, stateDirMode); err != nil {
		return err
	}
	for _, n := range []string{AuditFile, LockFile} {
		info, err := f.Lstat(n)
		switch {
		case errors.Is(err, fs.ErrNotExist):
			c, err := f.OpenFile(n, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
			if err != nil {
				return fmt.Errorf("create %s: %w", n, err)
			}
			if err := c.Close(); err != nil {
				return fmt.Errorf("close %s: %w", n, err)
			}
		case err != nil:
			return fmt.Errorf("stat %s: %w", n, err)
		case !info.Mode.IsRegular():
			return refuse("%s exists and is not a regular file; remove it by hand", n)
		}
		if err := ensureOwned(f, n, stateFileMode); err != nil {
			return err
		}
	}
	return nil
}
