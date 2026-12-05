// Package membership is the one apply-a-membership-change routine shared by the access-user CLI and the portal:
// lock, re-read, write, verify, audit. It never installs signal handlers (process-global state belongs to callers).
package membership

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/gpropersi/apps/platform/access/internal/audit"
	"github.com/gpropersi/apps/platform/access/internal/cfgroup"
	"github.com/gpropersi/apps/platform/access/internal/hostfs"
)

// Op is a membership operation.
type Op string

// The two operations.
const (
	OpAdd Op = "add"
	OpRm  Op = "rm"
)

// ResultCode is the outcome of Apply.
type ResultCode string

// Outcomes. All but ErrBusy are reported here with a nil error.
const (
	CodeOK          ResultCode = "ok"
	CodeNoop        ResultCode = "noop"
	CodeRefused     ResultCode = "refused"
	CodeStale       ResultCode = "stale"
	CodeError       ResultCode = "error"
	CodeMismatch    ResultCode = "mismatch"
	CodeAuditFailed ResultCode = "audit_failed"
)

// ErrBusy is the one busy sentinel (the lock was not taken within LockWait).
var ErrBusy = audit.ErrBusy

// ErrWouldEmpty means the change would leave zero email include rules.
var ErrWouldEmpty = errors.New("refusing: this would leave the group with no email members")

// LockWaitDefault is the production lock wait.
const LockWaitDefault = 30 * time.Second

const redacted = "[redacted]"

// Client is the part of cfgroup.Client this package uses.
type Client interface {
	Get(ctx context.Context, accountID, groupID string) (cfgroup.Group, error)
	Put(ctx context.Context, accountID, groupID string, g cfgroup.Group) (cfgroup.Group, error)
}

// Deps carries everything Apply needs; all of it is injectable.
type Deps struct {
	Client    Client
	Config    hostfs.Config
	LockPath  string
	AuditPath string
	LockWait  time.Duration
	Now       func() time.Time
	Log       func(string)
}

func (d Deps) now() time.Time {
	if d.Now != nil {
		return d.Now()
	}
	return time.Now()
}

func (d Deps) logf(format string, a ...any) {
	if d.Log != nil {
		d.Log(d.scrub(fmt.Sprintf(format, a...)))
	}
}

// scrub removes the token from any text that may be logged or audited.
func (d Deps) scrub(s string) string {
	if d.Config.Token == "" {
		return s
	}
	return strings.ReplaceAll(s, d.Config.Token, redacted)
}

// Preview is what Plan shows.
type Preview struct {
	Before, After []string
	Changed       bool
	Warnings      []string
}

// Result is the outcome of Apply.
type Result struct {
	Code          ResultCode
	Before, After int
	Detail        string
	AuditErr      error
}

func applyOp(g cfgroup.Group, op Op, email string) (cfgroup.Group, bool) {
	switch op {
	case OpAdd:
		return cfgroup.WithEmail(g, email)
	case OpRm:
		return cfgroup.WithoutEmail(g, email)
	}
	return g, false // fail closed: an unknown op changes nothing
}

// Plan reads the group (read-only) and computes the change. A removal that would leave no email member returns the
// preview together with ErrWouldEmpty.
func Plan(ctx context.Context, c Client, cfg hostfs.Config, op Op, email string) (Preview, error) {
	n, err := cfgroup.NormalizeEmail(email)
	if err != nil {
		return Preview{}, err
	}
	g, err := c.Get(ctx, cfg.AccountID, cfg.GroupID)
	if err != nil {
		return Preview{}, err
	}
	want, changed := applyOp(g, op, n)
	p := Preview{Before: cfgroup.Emails(g), After: cfgroup.Emails(want), Changed: changed, Warnings: cfgroup.Warnings(g)}
	if changed && len(p.After) == 0 {
		return p, ErrWouldEmpty
	}
	return p, nil
}

func sameGroup(a, b cfgroup.Group) bool {
	return slices.Equal(cfgroup.Emails(a), cfgroup.Emails(b)) && cfgroup.SameExceptEmails(a, b)
}

// Apply makes one change under the lock, in this order: take the lock, read the group, compute the change (no-op,
// stale and would-empty checks), put it, re-read to verify, append the audit line. err is non-nil only for ErrBusy.
func Apply(ctx context.Context, d Deps, op Op, email, actor string, expectedBefore []string) (Result, error) {
	n, nerr := cfgroup.NormalizeEmail(email)
	if nerr != nil {
		return Result{Code: CodeRefused, Detail: "invalid email"}, nil
	}
	unlock, err := audit.Lock(d.LockPath, d.LockWait)
	if err != nil {
		if errors.Is(err, ErrBusy) {
			d.logf("apply %s: lock busy after %s", op, d.LockWait)
			return Result{}, ErrBusy
		}
		d.logf("apply %s: lock failed: %v", op, err)
		return Result{Code: CodeError, Detail: d.scrub("lock failed: " + err.Error())}, nil
	}
	defer unlock()

	finish := func(r Result) (Result, error) {
		r.Detail = d.scrub(r.Detail)
		auditResult := string(r.Code)
		if r.Code == CodeAuditFailed {
			auditResult = string(CodeOK)
		}
		aerr := audit.Append(d.AuditPath, audit.Entry{
			Time: d.now().UTC().Format(time.RFC3339), Actor: actor, Action: string(op), Email: n,
			Before: r.Before, After: r.After, Result: auditResult, Detail: r.Detail,
		})
		if aerr != nil {
			r.AuditErr = errors.New(d.scrub(aerr.Error()))
			d.logf("apply %s: audit append failed: %v", op, r.AuditErr)
			if r.Code == CodeOK {
				r.Code = CodeAuditFailed
			}
		}
		d.logf("apply %s: result=%s before=%d after=%d", op, r.Code, r.Before, r.After)
		return r, nil
	}

	pre, err := d.Client.Get(ctx, d.Config.AccountID, d.Config.GroupID)
	if err != nil {
		return finish(Result{Code: CodeError, Detail: "read failed: " + err.Error()})
	}
	before := cfgroup.Emails(pre)
	want, changed := applyOp(pre, op, n)
	if !changed {
		return finish(Result{Code: CodeNoop, Before: len(before), After: len(before), Detail: "no change needed"})
	}
	wantEmails := cfgroup.Emails(want)
	res := Result{Before: len(before), After: len(wantEmails)}
	if expectedBefore != nil && !slices.Equal(before, expectedBefore) {
		res.After = res.Before
		res.Code, res.Detail = CodeStale, "group changed since the preview"
		return finish(res)
	}
	if len(wantEmails) == 0 {
		res.After = res.Before
		res.Code, res.Detail = CodeRefused, "would leave the group with no email members"
		return finish(res)
	}

	_, perr := d.Client.Put(ctx, d.Config.AccountID, d.Config.GroupID, want)
	var reread cfgroup.Group
	var rerr error
	if perr == nil {
		reread, rerr = d.Client.Get(ctx, d.Config.AccountID, d.Config.GroupID)
	}
	if perr == nil && rerr == nil {
		if slices.Equal(cfgroup.Emails(reread), wantEmails) && cfgroup.SameExceptEmails(pre, reread) {
			res.Code, res.Detail = CodeOK, "verified"
			return finish(res)
		}
		res.Code, res.Detail = CodeMismatch, "the re-read did not match the intended group"
		return finish(res)
	}
	cause := perr
	if cause == nil {
		cause = rerr
	}
	again, gerr := d.Client.Get(ctx, d.Config.AccountID, d.Config.GroupID)
	res.After = res.Before
	if gerr == nil && sameGroup(pre, again) {
		if perr != nil {
			res.Code, res.Detail = CodeError, "write failed, group unchanged: "+cause.Error()
		} else {
			res.Code, res.Detail = CodeMismatch, "write accepted but not visible, group unchanged: "+cause.Error()
		}
		return finish(res)
	}
	res.Code, res.Detail = CodeMismatch, "write state unknown: "+cause.Error()
	return finish(res)
}

// Refuse appends one `refused` audit line under a short lock (the CLI uses it for refusals after Plan). A lock
// timeout counts as a failed append.
func Refuse(d Deps, op Op, email, actor string, before int, detail string) error {
	n, err := cfgroup.NormalizeEmail(email)
	if err != nil {
		n = strings.TrimSpace(email)
	}
	unlock, err := audit.Lock(d.LockPath, d.LockWait)
	if err != nil {
		return errors.New(d.scrub(err.Error()))
	}
	defer unlock()
	if err := audit.Append(d.AuditPath, audit.Entry{
		Time: d.now().UTC().Format(time.RFC3339), Actor: actor, Action: string(op), Email: n,
		Before: before, After: before, Result: string(CodeRefused), Detail: d.scrub(detail),
	}); err != nil {
		return errors.New(d.scrub(err.Error()))
	}
	return nil
}
