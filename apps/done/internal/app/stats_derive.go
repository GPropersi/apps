package app

import (
	"strings"
	"time"
)

// statsHeatmapDays is the heatmap's rolling span: 365 days ending today, widened back to the week start.
const statsHeatmapDays = 365

// tallyUnit picks the figure of the item's tally unit out of a sum of counts and a number of done days: done days for
// a once item (a Together day counts once), the sum of counts otherwise.
func tallyUnit(mode string, sum, days int64) int64 {
	if mode == "once" {
		return days
	}
	return sum
}

// heatLevel is a heatmap cell's shade 1..4: a once item is always 4, a counts item scales its day total against the
// window's largest day total.
func heatLevel(mode string, total, peak int64) int {
	if mode == "once" {
		return 4
	}
	if peak <= 0 || total <= 0 {
		return 1
	}
	return max(1, min(int((total*4+peak-1)/peak), 4))
}

// weekdayName is the lower-case English name used in the API.
func weekdayName(w time.Weekday) string {
	return strings.ToLower(w.String())
}

// weekdayOrder lists the seven weekdays starting at the week start.
func weekdayOrder(start WeekStartDay) []time.Weekday {
	first := time.Monday
	if start == WeekStartSunday {
		first = time.Sunday
	}
	out := make([]time.Weekday, 7)
	for i := range out {
		out[i] = time.Weekday((int(first) + i) % 7)
	}
	return out
}

// weekdayRow is one weekday's done-day count.
type weekdayRow struct {
	Weekday string `json:"weekday"`
	Days    int    `json:"days"`
}

// weekdayBars builds the seven weekday entries from per-ISO-weekday counts (1 Monday .. 7 Sunday) and the most often
// weekday, the earliest in week order on a tie, nil when no day is done.
func weekdayBars(start WeekStartDay, isoDays map[int32]int64) (bars []weekdayRow, mostOften *string) {
	bars = make([]weekdayRow, 0, 7)
	var best int64
	for _, w := range weekdayOrder(start) {
		iso := int32(w)
		if w == time.Sunday {
			iso = 7
		}
		n := isoDays[iso]
		name := weekdayName(w)
		bars = append(bars, weekdayRow{Weekday: name, Days: int(n)})
		if n > best {
			best = n
			mostOften = &name
		}
	}
	return bars, mostOften
}

// milestoneJSON is the milestones block: the fixed list, the all-time tally, the ones reached and the next one.
type milestoneJSON struct {
	List    []int `json:"list"`
	Total   int64 `json:"total"`
	Reached []int `json:"reached"`
	Next    *int  `json:"next"`
	ToGo    *int  `json:"to_go"`
}

// milestoneState derives the milestones block from the all-time tally.
func milestoneState(total int64) milestoneJSON {
	out := milestoneJSON{List: append([]int{}, milestones...), Total: total, Reached: []int{}}
	for _, m := range milestones {
		if int64(m) <= total {
			out.Reached = append(out.Reached, m)
			continue
		}
		if out.Next == nil {
			next, toGo := m, m-int(total)
			out.Next, out.ToGo = &next, &toGo
		}
	}
	return out
}
