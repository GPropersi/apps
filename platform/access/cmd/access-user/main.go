// Command access-user manages the Cloudflare Access group that gates every app (ls, add, rm, init, --check).
package main

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/signal"
	"regexp"
	"strings"
	"syscall"
	"time"
	"unsafe"

	"github.com/gpropersi/apps/platform/access/internal/cfgroup"
	"github.com/gpropersi/apps/platform/access/internal/hostfs"
	"github.com/gpropersi/apps/platform/access/internal/membership"
)

const usage = "usage: access-user ls | add <email> | rm <email> | init | --check  [--yes] [--operator=<login>]"

// Exit codes: 0 ok (or no change needed); 1 --check found a problem; 2 usage; 3 refused (invalid input, declined,
// stale preview, lock busy, would empty the group); 4 error (nothing changed or an unusable host/API); 5 unknown (the
// write state did not verify, or the group changed but the audit line failed).
const (
	rcOK      = 0
	rcCheck   = 1
	rcUsage   = 2
	rcRefused = 3
	rcError   = 4
	rcUnknown = 5
)

const (
	rmNote   = "Removed. Their current Access session stays valid until it expires; for an incident, revoke the user's session in the Cloudflare Zero Trust dashboard."
	maxEmail = 1024 // bound on the raw argument before validation
)

const operatorFlag = "--operator="

// operatorRe bounds the operator login the host script passes; it becomes part of the audit actor.
var operatorRe = regexp.MustCompile(`^[A-Za-z0-9._-]{1,32}$`)

// version is set at build time by -ldflags "-X main.version=...".
var version = "dev"

// deps is every outside interaction of the CLI, so tests inject all of it.
type deps struct {
	stdin     io.Reader
	stdout    io.Writer
	stderr    io.Writer
	fs        hostfs.FS
	newClient func(cfg hostfs.Config, log func(string)) membership.Client
	isTTY     func() bool
	now       func() time.Time
	getenv    func(string) string
	log       func(string)
	lockPath  string
	auditPath string
	lockWait  time.Duration
	operator  string // validated --operator login; the audit actor when SUDO_USER is empty
}

func main() {
	os.Exit(run(os.Args[1:], os.Stdin, os.Stdout, os.Stderr))
}

// isTerminal is an ioctl(TCGETS) on fd 0; a /dev/null stdin is not a TTY.
func isTerminal() bool {
	var t syscall.Termios
	_, _, errno := syscall.Syscall(syscall.SYS_IOCTL, 0, uintptr(syscall.TCGETS), uintptr(unsafe.Pointer(&t)))
	return errno == 0
}

// run is the testable entry point with production dependencies; it returns the process exit code.
func run(args []string, stdin io.Reader, stdout, stderr io.Writer) int {
	return runWith(args, deps{
		stdin: stdin, stdout: stdout, stderr: stderr,
		fs: hostfs.OSFS{},
		newClient: func(cfg hostfs.Config, log func(string)) membership.Client {
			return cfgroup.NewClient(cfg.Token, cfgroup.WithLog(log))
		},
		isTTY:     isTerminal,
		now:       time.Now,
		getenv:    os.Getenv,
		log:       func(s string) { fmt.Fprintln(stderr, "access-user: "+s) },
		lockPath:  hostfs.LockFile,
		auditPath: hostfs.AuditFile,
		lockWait:  membership.LockWaitDefault,
	})
}

type parsed struct {
	action string
	email  string
	yes    bool
	oper   string
}

func parseArgs(args []string) (parsed, bool) {
	var p parsed
	if len(args) == 0 {
		return p, false
	}
	p.action = args[0]
	var rest []string
	for _, a := range args[1:] {
		if a == "--yes" {
			p.yes = true
			continue
		}
		if o, found := strings.CutPrefix(a, operatorFlag); found {
			if p.oper != "" || !operatorRe.MatchString(o) {
				return p, false
			}
			p.oper = o
			continue
		}
		rest = append(rest, a)
	}
	switch p.action {
	case "add", "rm":
		if len(rest) != 1 || len(rest[0]) > maxEmail || strings.HasPrefix(rest[0], "-") {
			return p, false
		}
		p.email = rest[0]
	case "ls", "init", "--check":
		if len(rest) != 0 || p.yes {
			return p, false
		}
	default:
		return p, false
	}
	return p, true
}

func runWith(args []string, d deps) int {
	p, ok := parseArgs(args)
	if !ok {
		fmt.Fprintln(d.stderr, usage)
		return rcUsage
	}
	d.operator = p.oper
	if d.log == nil {
		d.log = func(string) {}
	}
	ctx := context.Background()
	switch p.action {
	case "ls":
		return cmdLs(ctx, d)
	case "init":
		return cmdInit(d)
	case "--check":
		return cmdCheck(ctx, d)
	}
	return cmdChange(ctx, d, p)
}

func (d deps) client(cfg hostfs.Config) membership.Client { return d.newClient(cfg, d.log) }

func (d deps) membershipDeps(cfg hostfs.Config) membership.Deps {
	return membership.Deps{
		Client: d.client(cfg), Config: cfg, LockPath: d.lockPath, AuditPath: d.auditPath,
		LockWait: d.lockWait, Now: d.now, Log: d.log,
	}
}

func cmdLs(ctx context.Context, d deps) int {
	cfg, err := hostfs.LoadConfig(d.fs)
	if err != nil {
		fmt.Fprintln(d.stderr, err)
		return rcRefused
	}
	g, err := d.client(cfg).Get(ctx, cfg.AccountID, cfg.GroupID)
	if err != nil {
		fmt.Fprintln(d.stderr, "error: "+err.Error())
		return rcError
	}
	for _, e := range cfgroup.Emails(g) {
		fmt.Fprintln(d.stdout, e)
	}
	for _, w := range cfgroup.Warnings(g) {
		fmt.Fprintln(d.stderr, "warning: "+w)
	}
	return rcOK
}

func cmdInit(d deps) int {
	if err := hostfs.EnsureStateDir(d.fs); err != nil {
		fmt.Fprintln(d.stderr, err)
		if errors.Is(err, hostfs.ErrRefused) {
			return rcRefused
		}
		return rcError
	}
	fmt.Fprintf(d.stdout, "state dir %s and its files are in place (root:%d, setgid, audit.log and access.lock 0660)\n", hostfs.StateDir, hostfs.AccessGID)
	return rcOK
}

func cmdCheck(ctx context.Context, d deps) int {
	failed := false
	for _, p := range hostfs.Check(d.fs) {
		fmt.Fprintln(d.stdout, p.String())
		failed = true
	}
	if cfg, err := hostfs.LoadConfig(d.fs); err == nil {
		g, gerr := d.client(cfg).Get(ctx, cfg.AccountID, cfg.GroupID)
		switch {
		case gerr != nil:
			fmt.Fprintln(d.stdout, "FAIL group: cannot read the Access group: "+gerr.Error())
			failed = true
		case len(cfgroup.Emails(g)) == 0:
			fmt.Fprintln(d.stdout, "FAIL group: the Access group has no email include rule")
			failed = true
		}
	}
	if failed {
		return rcCheck
	}
	fmt.Fprintln(d.stdout, "OK")
	return rcOK
}

// confirm asks on the terminal; ok is true only on y/yes. detail explains a refusal.
func confirm(d deps, yes bool) (ok bool, detail string) {
	if yes {
		return true, ""
	}
	if !d.isTTY() {
		fmt.Fprintln(d.stderr, "refusing: no terminal for confirmation; pass --yes")
		return false, "no terminal for confirmation and no --yes"
	}
	fmt.Fprint(d.stdout, "Apply this change? [y/N] ")
	line, _ := bufio.NewReader(io.LimitReader(d.stdin, 256)).ReadString('\n')
	switch strings.ToLower(strings.TrimSpace(line)) {
	case "y", "yes":
		return true, ""
	}
	fmt.Fprintln(d.stderr, "declined")
	return false, "declined by the operator"
}

func (d deps) actor() string {
	if u := d.getenv("SUDO_USER"); u != "" {
		return "cli:" + u
	}
	if d.operator != "" {
		return "cli:" + d.operator
	}
	return "cli:unknown"
}

// refuse records a refusal after Plan; a failed append only warns.
func refuse(d deps, md membership.Deps, op membership.Op, email string, before int, detail string) int {
	if err := membership.Refuse(md, op, email, d.actor(), before, detail); err != nil {
		d.log("audit append failed: " + err.Error())
		fmt.Fprintln(d.stderr, "warning: audit line could not be written: "+err.Error())
	}
	return rcRefused
}

func cmdChange(ctx context.Context, d deps, p parsed) int {
	op := membership.Op(p.action)
	email, err := cfgroup.NormalizeEmail(p.email)
	if err != nil {
		fmt.Fprintln(d.stderr, "refusing: "+err.Error())
		return rcRefused
	}
	if d.fs.Geteuid() != 0 {
		fmt.Fprintln(d.stderr, "refusing: must run as root (the make target uses sudo)")
		return rcRefused
	}
	if err := hostfs.EnsureStateDir(d.fs); err != nil {
		fmt.Fprintln(d.stderr, err)
		if errors.Is(err, hostfs.ErrRefused) {
			return rcRefused
		}
		return rcError
	}
	cfg, err := hostfs.LoadConfig(d.fs)
	if err != nil {
		fmt.Fprintln(d.stderr, err)
		return rcRefused
	}
	md := d.membershipDeps(cfg)

	prev, err := membership.Plan(ctx, md.Client, cfg, op, email)
	switch {
	case errors.Is(err, membership.ErrWouldEmpty):
		fmt.Fprintln(d.stderr, err)
		return refuse(d, md, op, email, len(prev.Before), "would leave the group with no email members")
	case err != nil:
		fmt.Fprintln(d.stderr, "error: "+err.Error())
		return rcError
	}
	if !prev.Changed {
		if op == membership.OpAdd {
			fmt.Fprintln(d.stdout, "already a member: "+email)
		} else {
			fmt.Fprintln(d.stdout, "not a member: "+email)
		}
		return rcOK
	}
	if op == membership.OpAdd {
		fmt.Fprintln(d.stdout, "+ "+email)
	} else {
		fmt.Fprintln(d.stdout, "- "+email)
	}
	fmt.Fprintf(d.stdout, "members: %d -> %d\n", len(prev.Before), len(prev.After))
	for _, w := range prev.Warnings {
		fmt.Fprintln(d.stderr, "warning: "+w)
	}
	if ok, detail := confirm(d, p.yes); !ok {
		return refuse(d, md, op, email, len(prev.Before), detail)
	}

	// The ignore spans Apply and the report, so a closed pipe cannot turn the exit code into a SIGPIPE death.
	restore := ignoreSignals()
	defer restore()
	res, aerr := membership.Apply(ctx, md, op, email, d.actor(), prev.Before)
	return report(d, op, email, res, aerr)
}

var guardedSignals = []os.Signal{syscall.SIGHUP, syscall.SIGINT, syscall.SIGTERM, syscall.SIGPIPE}

// ignoreSignals keeps a Ctrl-C, a dropped ssh or a closed pipe from interrupting the write-then-audit window and
// returns the restore func. Signals already ignored before stay ignored; with none to reset, nothing is reset (a bare
// signal.Reset() would reset every handler).
func ignoreSignals() (restore func()) {
	var reset []os.Signal
	for _, s := range guardedSignals {
		if !signal.Ignored(s) {
			reset = append(reset, s)
		}
	}
	signal.Ignore(guardedSignals...)
	return func() {
		if len(reset) > 0 {
			signal.Reset(reset...)
		}
	}
}

func report(d deps, op membership.Op, email string, res membership.Result, err error) int {
	if errors.Is(err, membership.ErrBusy) {
		fmt.Fprintln(d.stderr, "busy: another change holds the lock; group unchanged, retry")
		return rcError
	}
	if err != nil {
		fmt.Fprintln(d.stderr, "error: "+err.Error())
		return rcError
	}
	warnAudit := func() {
		if res.AuditErr != nil {
			fmt.Fprintln(d.stderr, "warning: audit line could not be written: "+res.AuditErr.Error())
		}
	}
	switch res.Code {
	case membership.CodeOK:
		if op == membership.OpAdd {
			fmt.Fprintf(d.stdout, "added: %s (members: %d -> %d)\n", email, res.Before, res.After)
		} else {
			fmt.Fprintf(d.stdout, "removed: %s (members: %d -> %d)\n", email, res.Before, res.After)
			fmt.Fprintln(d.stdout, rmNote)
		}
		warnAudit()
		return rcOK
	case membership.CodeNoop:
		fmt.Fprintln(d.stdout, "no change needed: "+email)
		warnAudit()
		return rcOK
	case membership.CodeRefused:
		fmt.Fprintln(d.stderr, "refusing: "+res.Detail)
		warnAudit()
		return rcRefused
	case membership.CodeStale:
		fmt.Fprintln(d.stderr, "group changed since the preview; nothing written, retry")
		warnAudit()
		return rcRefused
	case membership.CodeError:
		fmt.Fprintln(d.stderr, "error: "+res.Detail)
		warnAudit()
		return rcError
	case membership.CodeMismatch:
		fmt.Fprintln(d.stderr, "warning: the write state is unknown or did not verify; check the group with ls before retrying")
		fmt.Fprintln(d.stderr, "detail: "+res.Detail)
		warnAudit()
		return rcUnknown
	case membership.CodeAuditFailed:
		fmt.Fprintln(d.stderr, "warning: group updated and verified, but the audit line could not be written: "+res.AuditErr.Error())
		return rcUnknown
	}
	fmt.Fprintln(d.stderr, "error: unknown result "+string(res.Code)) // fail closed
	return rcError
}
