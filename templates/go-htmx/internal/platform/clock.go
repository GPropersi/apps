package platform

import (
	"context"
	"time"
)

// Clock tells an app what time it is. Production code takes a Clock so tests can fix the time.
type Clock interface {
	Now(ctx context.Context) time.Time
}

// ClockFunc adapts a function to Clock (the test seam).
type ClockFunc func(ctx context.Context) time.Time

// Now calls f.
func (f ClockFunc) Now(ctx context.Context) time.Time { return f(ctx) }

// TestInstanceEnv is the env var the platform sets to "1" on a throwaway test instance, and nowhere else.
const TestInstanceEnv = "PLATFORM_TEST_INSTANCE"

type jobInstantKey struct{}

// jobInstant is the instant a test-instance job run was told to treat as "now", and the real time it was told.
type jobInstant struct {
	at    time.Time
	start time.Time
}

// withJobInstant returns ctx carrying at as the job's "now" from this moment on.
func withJobInstant(ctx context.Context, at time.Time) context.Context {
	return context.WithValue(ctx, jobInstantKey{}, jobInstant{at: at.UTC(), start: time.Now()})
}

// JobClock is the real clock, except inside a test-instance job run given a `now`: there it returns that instant plus
// the time elapsed since the run started, so time keeps moving. Only JobsHandler on a platform-started test instance
// attaches an instant, so in production JobClock is always time.Now.
type JobClock struct{}

// Now implements Clock.
func (JobClock) Now(ctx context.Context) time.Time {
	if ji, ok := ctx.Value(jobInstantKey{}).(jobInstant); ok {
		return ji.at.Add(time.Since(ji.start))
	}
	return time.Now()
}

// hasJobInstant reports whether ctx carries a job instant.
func hasJobInstant(ctx context.Context) bool {
	_, ok := ctx.Value(jobInstantKey{}).(jobInstant)
	return ok
}
