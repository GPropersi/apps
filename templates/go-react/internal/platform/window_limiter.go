package platform

import (
	"sync"
	"time"
)

// maxWindowLimiterKeys caps the keys a WindowLimiter tracks, so an unbounded key space cannot grow memory.
const maxWindowLimiterKeys = 10000

// WindowLimiter is a rolling-window rate limiter: at most limit calls per key inside any window. It fails closed:
// a non-positive limit or window refuses everything, and when the key cap is reached an unseen key is refused.
type WindowLimiter struct {
	mu     sync.Mutex
	limit  int
	window time.Duration
	now    func() time.Time
	hits   map[string][]time.Time
}

// NewWindowLimiter returns a limiter allowing limit calls per window for each key. now is called on every Allow,
// so a caller can pass a fake clock.
func NewWindowLimiter(limit int, window time.Duration, now func() time.Time) *WindowLimiter {
	if now == nil {
		now = time.Now
	}
	return &WindowLimiter{limit: limit, window: window, now: now, hits: map[string][]time.Time{}}
}

// RetryAfterSeconds converts a retryAfter duration to whole seconds for a Retry-After header: rounded up, minimum 1.
func RetryAfterSeconds(d time.Duration) int {
	secs := int(d / time.Second)
	if d%time.Second > 0 {
		secs++
	}
	if secs < 1 {
		secs = 1
	}
	return secs
}

// Allow records a call for key and reports ok. When refused, retryAfter is the time until the oldest call in the
// window expires (the whole window when the key cap refuses an unseen key).
func (l *WindowLimiter) Allow(key string) (retryAfter time.Duration, ok bool) {
	if l.window <= 0 {
		return time.Second, false // misconfigured: still a positive retryAfter
	}
	if l.limit <= 0 {
		return l.window, false
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	now := l.now()
	cutoff := now.Add(-l.window)
	for k, ts := range l.hits {
		i := 0
		for i < len(ts) && !ts[i].After(cutoff) {
			i++
		}
		if i == len(ts) {
			delete(l.hits, k)
		} else if i > 0 {
			l.hits[k] = ts[i:]
		}
	}
	ts, seen := l.hits[key]
	if !seen && len(l.hits) >= maxWindowLimiterKeys {
		return l.window, false
	}
	if len(ts) >= l.limit {
		return ts[0].Add(l.window).Sub(now), false
	}
	l.hits[key] = append(ts, now)
	return 0, true
}
