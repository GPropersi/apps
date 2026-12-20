// Package adminset answers "is this email an admin?" from the Cloudflare admins Access group. The answer is cached for
// at most 60 s, concurrent callers share one fetch, and every failure denies. It imports cfgroup only and holds a
// read-only Getter, so it has no way to write a group.
package adminset

import (
	"context"
	"errors"
	"fmt"
	"sort"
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
	return s
}

// IsAdmin reports whether email is an exact email member of the admins group. Any error means deny.
func (s *Set) IsAdmin(ctx context.Context, email string) (bool, error) {
	norm, err := cfgroup.NormalizeEmail(email)
	if err != nil {
		return false, nil
	}
	admins, err := s.load(ctx)
	if err != nil {
		return false, err
	}
	_, ok := admins[norm]
	return ok, nil
}

// Admins returns the normalized, sorted admin emails. It shares IsAdmin's cache, singleflight and failure classes;
// any error means the caller must deny.
func (s *Set) Admins(ctx context.Context) ([]string, error) {
	admins, err := s.load(ctx)
	if err != nil {
		return nil, err
	}
	out := make([]string, 0, len(admins))
	for e := range admins {
		out = append(out, e)
	}
	sort.Strings(out)
	return out, nil
}

// load returns the cached admin set, or fetches it (one fetch shared by concurrent callers). The map is never mutated.
func (s *Set) load(ctx context.Context) (map[string]struct{}, error) {
	s.mu.Lock()
	now := s.now()
	if s.hasCache && now.Before(s.fetchedAt.Add(s.ttl)) {
		a := s.admins
		s.mu.Unlock()
		return a, nil
	}
	if s.negErr != nil && now.Before(s.negUntil) {
		e := s.negErr
		s.mu.Unlock()
		return nil, e
	}
	if s.base.Err() != nil {
		s.mu.Unlock()
		return nil, &Error{class: ClassCanceled, err: s.base.Err()}
	}
	c := s.inflight
	if c == nil {
		d, full := s.deadline(ctx)
		if d <= 0 {
			s.mu.Unlock()
			return nil, &Error{class: ClassTimeout, err: errors.New("request budget spent before the admin fetch")}
		}
		c = &call{done: make(chan struct{})}
		s.inflight = c
		go s.fetch(c, d, full)
	}
	s.mu.Unlock()

	select {
	case <-c.done:
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-s.base.Done():
		return nil, &Error{class: ClassCanceled, err: s.base.Err()}
	}
	if c.err != nil {
		return nil, c.err
	}
	return c.admins, nil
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

// outcome is the classified result of one admins-group read.
type outcome struct {
	admins map[string]struct{}
	err    *Error
	class  string
}

// read performs one admins-group Get under timeout d, derived from parent and from the server-lifetime context, and
// classifies the result. It logs the two phase lines and touches no Set state.
func (s *Set) read(parent context.Context, d time.Duration) outcome {
	t0 := time.Now()
	s.logf(fmt.Sprintf("admin group read: start timeout=%s", d.Round(time.Millisecond)))
	fctx, cancel := context.WithTimeout(parent, d)
	stop := context.AfterFunc(s.base, cancel)
	g, err := s.getter.Get(fctx, s.accountID, s.groupID)
	fctxErr := fctx.Err()
	stop()
	cancel()

	var o outcome
	fail := func(class string, e error) { o.err, o.class = &Error{class: class, err: e}, class }
	switch {
	case err != nil:
		switch {
		case s.base.Err() != nil || errors.Is(fctxErr, context.Canceled):
			fail(ClassCanceled, err)
		case errors.Is(err, context.DeadlineExceeded) || errors.Is(fctxErr, context.DeadlineExceeded):
			fail(ClassTimeout, err)
		default:
			fail(ClassReadFailed, err)
		}
	case len(g.Exclude) > 0 || len(g.Require) > 0:
		fail(ClassUnsupportedRules, errors.New("admin group has exclude or require rules"))
	default:
		emails := cfgroup.Emails(g)
		if len(emails) == 0 {
			fail(ClassNoAdmins, ErrNoAdmins)
		} else {
			o.admins = make(map[string]struct{}, len(emails))
			for _, e := range emails {
				o.admins[e] = struct{}{}
			}
		}
	}

	// The error text is logged as is: the cfgroup client already scrubs the token from its errors.
	class, detail := "ok", ""
	if o.err != nil {
		class = o.class
		errText := o.err.Error()
		if err != nil {
			errText = err.Error()
		}
		detail = " error=" + errText
	}
	s.logf(fmt.Sprintf("admin group read: end class=%s admins=%d %s%s", class, len(o.admins), time.Since(t0).Round(time.Millisecond), detail))
	return o
}

// IsAdminFresh is IsAdmin without the cache: it always performs its own admins-group read (never joining an earlier
// fetch) under the same timeout and failure classes. Any error means deny. On success it refreshes the cache unless
// a newer read already did; on failure it leaves the cache, negative cache and in-flight call untouched.
func (s *Set) IsAdminFresh(ctx context.Context, email string) (bool, error) {
	norm, err := cfgroup.NormalizeEmail(email)
	if err != nil {
		return false, nil
	}
	if s.base.Err() != nil {
		return false, &Error{class: ClassCanceled, err: s.base.Err()}
	}
	d, _ := s.deadline(ctx)
	if d <= 0 {
		return false, &Error{class: ClassTimeout, err: errors.New("request budget spent before the admin fetch")}
	}
	started := s.now()
	o := s.read(ctx, d)
	if o.err != nil {
		return false, o.err
	}
	s.mu.Lock()
	if !started.Before(s.fetchedAt) {
		s.admins, s.fetchedAt, s.hasCache = o.admins, started, true
		s.negErr = nil
	}
	s.mu.Unlock()
	_, ok := o.admins[norm]
	return ok, nil
}

func (s *Set) fetch(c *call, d time.Duration, full bool) {
	started := s.now()
	o := s.read(s.base, d)

	s.mu.Lock()
	// An older read never overwrites or clears what a newer one stored.
	if !started.Before(s.fetchedAt) {
		if o.err == nil {
			s.admins, s.fetchedAt, s.hasCache = o.admins, started, true
			s.negErr = nil
		} else {
			s.hasCache, s.admins = false, nil
			cls := o.class
			if cls != ClassCanceled && (cls != ClassTimeout || full) {
				s.negErr, s.negUntil = o.err, s.now().Add(s.negTTL)
			}
		}
	}
	if o.err != nil {
		c.admins, c.err = nil, o.err
	} else {
		c.admins, c.err = o.admins, nil
	}
	s.inflight = nil
	s.mu.Unlock()
	close(c.done)
}
