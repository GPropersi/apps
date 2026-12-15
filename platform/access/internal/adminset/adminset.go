// Package adminset answers "is this email an admin?" from the Cloudflare admins Access group. The answer is cached for
// at most 60 s, concurrent callers share one fetch, and every failure denies. It imports cfgroup only and holds a
// read-only Getter, so it has no way to write a group.
package adminset

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"time"

	"github.com/gpropersi/apps/platform/access/internal/cfgroup"
)

const (
	// MaxTTL is the longest an answer is cached; WithTTL clamps to it.
	MaxTTL = 60 * time.Second
	// DefaultFetchTimeout is the fetch deadline New uses.
	DefaultFetchTimeout = 8 * time.Second
	// MaxFetchTimeout is the largest WithFetchTimeout value; larger values are clamped to it.
	MaxFetchTimeout = 10 * time.Second
	// DefaultNegativeTTL is how long a failed fetch is remembered.
	DefaultNegativeTTL = 5 * time.Second
	// requestMargin is left of the caller's request deadline after the fetch.
	requestMargin = time.Second
)

// Error classes returned by Error.Class.
const (
	ClassUnsupportedRules = "unsupported_rules"
	ClassNoAdmins         = "no_admins"
	ClassTimeout          = "timeout"
	ClassReadFailed       = "read_failed"
	ClassCanceled         = "canceled"
)

// ErrNoAdmins means the group has no exact email include rule, so nobody is an admin.
var ErrNoAdmins = errors.New("admin group has no email members")

// Error is a classed admin-check failure. It never carries an email or the token.
type Error struct {
	class string
	err   error
}

func (e *Error) Error() string { return "admin check failed (" + e.class + "): " + e.err.Error() }
func (e *Error) Unwrap() error { return e.err }

// Class is the short error class that RequireAdmin logs.
func (e *Error) Class() string { return e.class }

// Getter is the only Cloudflare access the set has: a read.
type Getter interface {
	Get(ctx context.Context, accountID, groupID string) (cfgroup.Group, error)
}

// Option configures New.
type Option func(*Set)

// WithTTL sets the success cache lifetime (default and maximum 60 s).
func WithTTL(d time.Duration) Option { return func(s *Set) { s.ttl = d } }

// WithFetchTimeout sets the fetch deadline (default 8 s, clamped to 10 s).
func WithFetchTimeout(d time.Duration) Option { return func(s *Set) { s.fetchTimeout = d } }

// WithNegativeTTL sets how long a failed fetch is remembered (default 5 s, never above the TTL).
func WithNegativeTTL(d time.Duration) Option { return func(s *Set) { s.negTTL = d } }

// WithBaseContext sets the server-lifetime context every fetch derives from.
func WithBaseContext(ctx context.Context) Option { return func(s *Set) { s.base = ctx } }

// WithClock injects the clock that drives cache expiry.
func WithClock(f func() time.Time) Option { return func(s *Set) { s.now = f } }

// WithLog sends one line per fetch phase to f (never emails).
func WithLog(f func(string)) Option { return func(s *Set) { s.logf = f } }

type call struct {
	done   chan struct{}
	admins map[string]struct{}
	err    error
}

// Set is the cached admin list.
type Set struct {
	getter       Getter
	accountID    string
	groupID      string
	ttl          time.Duration
	fetchTimeout time.Duration
	negTTL       time.Duration
	base         context.Context
	now          func() time.Time
	logf         func(string)

	mu        sync.Mutex
	admins    map[string]struct{}
	fetchedAt time.Time
	hasCache  bool
	negErr    error
	negUntil  time.Time
	inflight  *call
}

// New builds a Set reading adminGroupID in accountID through g.
func New(g Getter, accountID, adminGroupID string, opts ...Option) *Set {
	s := &Set{
		getter: g, accountID: accountID, groupID: adminGroupID,
		ttl: MaxTTL, fetchTimeout: DefaultFetchTimeout, negTTL: DefaultNegativeTTL,
		base: context.Background(), now: time.Now, logf: func(string) {},
	}
	for _, o := range opts {
		o(s)
	}
	if s.ttl <= 0 || s.ttl > MaxTTL {
		s.ttl = MaxTTL
	}
	if s.fetchTimeout <= 0 {
		s.fetchTimeout = DefaultFetchTimeout
	}
	if s.fetchTimeout > MaxFetchTimeout {
		s.fetchTimeout = MaxFetchTimeout
	}
	if s.negTTL < 0 {
		s.negTTL = DefaultNegativeTTL
	}
	if s.negTTL > s.ttl {
		s.negTTL = s.ttl
	}
	if s.base == nil {
		s.base = context.Background()
	}
	if s.now == nil {
		s.now = time.Now
	}
	if s.logf == nil {
		s.logf = func(string) {}
	}
	return s
}

// IsAdmin reports whether email is an exact email member of the admins group. Any error means deny.
func (s *Set) IsAdmin(ctx context.Context, email string) (bool, error) {
	norm, err := cfgroup.NormalizeEmail(email)
	if err != nil {
		return false, nil
	}
	s.mu.Lock()
	now := s.now()
	if s.hasCache && now.Before(s.fetchedAt.Add(s.ttl)) {
		_, ok := s.admins[norm]
		s.mu.Unlock()
		return ok, nil
	}
	if s.negErr != nil && now.Before(s.negUntil) {
		e := s.negErr
		s.mu.Unlock()
		return false, e
	}
	if s.base.Err() != nil {
		s.mu.Unlock()
		return false, &Error{class: ClassCanceled, err: s.base.Err()}
	}
	c := s.inflight
	if c == nil {
		d, full := s.deadline(ctx)
		if d <= 0 {
			s.mu.Unlock()
			return false, &Error{class: ClassTimeout, err: errors.New("request budget spent before the admin fetch")}
		}
		c = &call{done: make(chan struct{})}
		s.inflight = c
		go s.fetch(c, d, full)
	}
	s.mu.Unlock()

	select {
	case <-c.done:
	case <-ctx.Done():
		return false, ctx.Err()
	case <-s.base.Done():
		return false, &Error{class: ClassCanceled, err: s.base.Err()}
	}
	if c.err != nil {
		return false, c.err
	}
	_, ok := c.admins[norm]
	return ok, nil
}

// deadline returns the fetch deadline and whether it is the full fetch timeout. It uses real time for the caller's
// deadline (the injected clock only drives cache expiry).
func (s *Set) deadline(ctx context.Context) (time.Duration, bool) {
	d := s.fetchTimeout
	if dl, ok := ctx.Deadline(); ok {
		if left := time.Until(dl) - requestMargin; left < d {
			return left, false
		}
	}
	return d, true
}

// err2s is the error text for the log: the cfgroup client already scrubs the token from its errors.
func err2s(cause, out error) string {
	if cause != nil {
		return cause.Error()
	}
	return out.Error()
}

func (s *Set) fetch(c *call, d time.Duration, full bool) {
	started := s.now()
	t0 := time.Now()
	s.logf(fmt.Sprintf("admin group read: start timeout=%s", d.Round(time.Millisecond)))
	fctx, cancel := context.WithTimeout(s.base, d)
	g, err := s.getter.Get(fctx, s.accountID, s.groupID)
	fctxErr := fctx.Err()
	cancel()

	var admins map[string]struct{}
	var out error
	switch {
	case err != nil:
		switch {
		case s.base.Err() != nil:
			out = &Error{class: ClassCanceled, err: err}
		case errors.Is(err, context.DeadlineExceeded) || errors.Is(fctxErr, context.DeadlineExceeded):
			out = &Error{class: ClassTimeout, err: err}
		default:
			out = &Error{class: ClassReadFailed, err: err}
		}
	case len(g.Exclude) > 0 || len(g.Require) > 0:
		out = &Error{class: ClassUnsupportedRules, err: errors.New("admin group has exclude or require rules")}
	default:
		emails := cfgroup.Emails(g)
		if len(emails) == 0 {
			out = &Error{class: ClassNoAdmins, err: ErrNoAdmins}
		} else {
			admins = make(map[string]struct{}, len(emails))
			for _, e := range emails {
				admins[e] = struct{}{}
			}
		}
	}

	class, count, detail := "ok", len(admins), ""
	if out != nil {
		class = out.(*Error).class
		detail = " error=" + err2s(err, out)
	}
	s.logf(fmt.Sprintf("admin group read: end class=%s admins=%d %s%s", class, count, time.Since(t0).Round(time.Millisecond), detail))

	s.mu.Lock()
	if out == nil {
		s.admins, s.fetchedAt, s.hasCache = admins, started, true
		s.negErr = nil
	} else {
		s.hasCache, s.admins = false, nil
		cls := out.(*Error).class
		if cls != ClassCanceled && (cls != ClassTimeout || full) {
			s.negErr, s.negUntil = out, s.now().Add(s.negTTL)
		}
	}
	c.admins, c.err = admins, out
	s.inflight = nil
	s.mu.Unlock()
	close(c.done)
}
