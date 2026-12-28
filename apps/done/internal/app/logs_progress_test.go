package app

import "testing"

func TestDayGoal(t *testing.T) {
	if got := dayGoal("once", 5); got != 1 {
		t.Errorf("once goal %d", got)
	}
	if got := dayGoal("counts", 4); got != 4 {
		t.Errorf("counts goal %d", got)
	}
	if got := dayGoal("counts", 0); got != 1 {
		t.Errorf("counts unset goal %d", got)
	}
}

func TestWeekProgress(t *testing.T) {
	d := Day{Year: 2026, Month: 12, Day: 21}
	counts := map[Day]int64{d: 3, d.AddDays(1): 0, d.AddDays(2): 1, d.AddDays(3): 5}
	cases := []struct {
		name string
		kind string
		goal int64
		want int
	}{
		{"total", "total", 1, 9},
		{"days once", "days", 1, 3},
		{"days counts", "days", 3, 2},
		{"none", "none", 1, 0},
	}
	for _, c := range cases {
		if got := weekProgress(c.kind, c.goal, counts); got != c.want {
			t.Errorf("%s: got %d want %d", c.name, got, c.want)
		}
	}
	// A note-only day (count 0) never makes a day done or adds to the total.
	if got := weekProgress("days", 1, map[Day]int64{d: 0}); got != 0 {
		t.Errorf("note-only day counted: %d", got)
	}
	if got := weekProgress("total", 1, map[Day]int64{d: 0}); got != 0 {
		t.Errorf("note-only day totalled: %d", got)
	}
}

func TestCrossed(t *testing.T) {
	if !crossed(4, 5, 5) || crossed(5, 6, 5) || crossed(6, 4, 5) || crossed(1, 4, 5) {
		t.Errorf("crossed boundary wrong")
	}
}

func TestMilestoneCrossed(t *testing.T) {
	cases := []struct {
		before, after int64
		want          int
		ok            bool
	}{
		{9, 10, 10, true},
		{10, 11, 0, false},
		{9, 60, 50, true},
		{0, 600, 500, true},
		{60, 9, 0, false},
		{49, 49, 0, false},
	}
	for _, c := range cases {
		got, ok := milestoneCrossed(c.before, c.after)
		if got != c.want || ok != c.ok {
			t.Errorf("%d->%d: got %d,%v want %d,%v", c.before, c.after, got, ok, c.want, c.ok)
		}
	}
}
