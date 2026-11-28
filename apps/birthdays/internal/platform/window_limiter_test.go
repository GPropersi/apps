package platform

import (
	"fmt"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func newWindowClock() *clock {
	return &clock{t: time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)}
}

func TestWindowLimiterAllowsLimitThenRefuses(t *testing.T) {
	c := newWindowClock()
	l := NewWindowLimiter(3, 60*time.Second, c.now)
	for i := range 3 {
		if _, ok := l.Allow("a"); !ok {
			t.Fatalf("call %d refused", i)
		}
		c.t = c.t.Add(10 * time.Second)
	}
	// first hit at t0, now t0+30s: oldest expires in 30s
	wait, ok := l.Allow("a")
	if ok || wait != 30*time.Second {
		t.Fatalf("ok=%v wait=%v", ok, wait)
	}
}

func TestWindowLimiterRecoversAfterWindow(t *testing.T) {
	c := newWindowClock()
	l := NewWindowLimiter(1, 60*time.Second, c.now)
	l.Allow("a")
	c.t = c.t.Add(60*time.Second - time.Nanosecond)
	if wait, ok := l.Allow("a"); ok || wait != time.Nanosecond {
		t.Fatalf("just before: ok=%v wait=%v", ok, wait)
	}
	c.t = c.t.Add(time.Nanosecond)
	if _, ok := l.Allow("a"); !ok {
		t.Fatal("refused at exactly the window")
	}
}

func TestRetryAfterSeconds(t *testing.T) {
	for _, tc := range []struct {
		d    time.Duration
		want int
	}{
		{1500 * time.Millisecond, 2},
		{3 * time.Second, 3},
		{time.Second, 1},
		{time.Nanosecond, 1},
		{0, 1},
		{-time.Second, 1},
	} {
		if got := RetryAfterSeconds(tc.d); got != tc.want {
			t.Fatalf("RetryAfterSeconds(%v)=%d want %d", tc.d, got, tc.want)
		}
	}
}

func TestWindowLimiterKeysIndependent(t *testing.T) {
	c := newWindowClock()
	l := NewWindowLimiter(1, time.Minute, c.now)
	l.Allow("a")
	if _, ok := l.Allow("b"); !ok {
		t.Fatal("independent key refused")
	}
}

func TestWindowLimiterPrunes(t *testing.T) {
	c := newWindowClock()
	l := NewWindowLimiter(2, time.Minute, c.now)
	l.Allow("a")
	l.Allow("b")
	c.t = c.t.Add(61 * time.Second)
	l.Allow("c")
	l.mu.Lock()
	n := len(l.hits)
	l.mu.Unlock()
	if n != 1 {
		t.Fatalf("expired keys kept: %d", n)
	}
}

func TestWindowLimiterKeyCap(t *testing.T) {
	c := newWindowClock()
	l := NewWindowLimiter(1, time.Minute, c.now)
	for i := range maxWindowLimiterKeys {
		if _, ok := l.Allow(fmt.Sprint("k", i)); !ok {
			t.Fatalf("key %d refused", i)
		}
	}
	wait, ok := l.Allow("unseen")
	if ok || wait != time.Minute {
		t.Fatalf("unseen key: ok=%v wait=%v", ok, wait)
	}
	// a tracked key is still evaluated normally (refused by its own limit)
	if _, ok := l.Allow("k0"); ok {
		t.Fatal("tracked key over limit allowed")
	}
	c.t = c.t.Add(time.Minute)
	if _, ok := l.Allow("unseen"); !ok {
		t.Fatal("unseen key refused after expiry freed the map")
	}
}

func TestWindowLimiterZeroConfigRefuses(t *testing.T) {
	c := newWindowClock()
	for _, l := range []*WindowLimiter{
		NewWindowLimiter(0, time.Minute, c.now),
		NewWindowLimiter(-1, time.Minute, c.now),
		NewWindowLimiter(5, 0, c.now),
		NewWindowLimiter(5, -time.Second, c.now),
	} {
		wait, ok := l.Allow("a")
		if ok || wait <= 0 {
			t.Fatalf("misconfigured limiter: ok=%v wait=%v", ok, wait)
		}
	}
}

func TestWindowLimiterConcurrent(t *testing.T) {
	c := newWindowClock()
	l := NewWindowLimiter(5, time.Minute, c.now)
	var wins atomic.Int32
	var wg sync.WaitGroup
	start := make(chan struct{})
	for range 40 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			if _, ok := l.Allow("same"); ok {
				wins.Add(1)
			}
		}()
	}
	close(start)
	wg.Wait()
	if wins.Load() != 5 {
		t.Fatalf("wins=%d want 5", wins.Load())
	}
}
