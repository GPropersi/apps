package app

// milestones is the all-time-tally thresholds a write can celebrate; the stats step reuses this list. The tally is the
// sum of counts, except for a once-a-day item where it is the number of done days (a Together day counts once).
var milestones = []int{10, 50, 100, 250, 500}

// dayGoal is the count that makes a day done for a `days` target: 1 for a once item, the daily goal for counts.
func dayGoal(mode string, dailyGoal int) int64 {
	if mode == "counts" && dailyGoal > 1 {
		return int64(dailyGoal)
	}
	return 1
}

// weekProgress is the week's progress for a target kind over the per-day counts of that week: "total" sums them,
// "days" counts the days at or above goal, anything else (none, unknown) is 0. Note-only days carry count 0 and so
// add nothing.
func weekProgress(targetKind string, goal int64, dayCounts map[Day]int64) int {
	var progress int64
	for _, c := range dayCounts {
		switch targetKind {
		case "total":
			progress += c
		case "days":
			if c >= goal && c > 0 {
				progress++
			}
		}
	}
	return int(progress)
}

// crossed reports whether the value moved upward past threshold: before < threshold <= after.
func crossed(before, after, threshold int64) bool {
	return before < threshold && threshold <= after
}

// milestoneCrossed returns the largest milestone passed upward by a move from before to after.
func milestoneCrossed(before, after int64) (int, bool) {
	best, found := 0, false
	for _, m := range milestones {
		if crossed(before, after, int64(m)) && m > best {
			best, found = m, true
		}
	}
	return best, found
}
