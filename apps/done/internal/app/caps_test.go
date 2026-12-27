package app

import (
	"os"
	"regexp"
	"strconv"
	"strings"
	"testing"
)

func TestNoteBytesVectors(t *testing.T) {
	for _, c := range loadVectors(t).NoteBytes {
		if len(c.Text) != c.Bytes {
			t.Errorf("%s: fixture says %d bytes, text is %d", c.Name, c.Bytes, len(c.Text))
		}
		if got := validNote(c.Text); got != c.Valid {
			t.Errorf("%s: validNote = %v, want %v", c.Name, got, c.Valid)
		}
	}
}

func TestValidNoteRejectsInvalidUTF8(t *testing.T) {
	for _, s := range []string{"\xff", "ab\xc3", "ok\xe2\x82"} {
		if validNote(s) {
			t.Errorf("validNote(%q) = true, want false", s)
		}
	}
}

func TestNameChars(t *testing.T) {
	const emoji = "\U0001F600"
	n60 := strings.Repeat(emoji, 60)
	if got := nameChars(n60); got != 60 || len(n60) != 240 {
		t.Fatalf("60-rune name: chars=%d bytes=%d, want 60 and 240", got, len(n60))
	}
	if got := nameChars(n60 + emoji); got != maxItemNameChars+1 {
		t.Fatalf("61-rune name: chars=%d, want 61 (over the cap)", got)
	}
	if nameChars(n60) > maxItemNameChars {
		t.Fatal("a 60-rune name must fit maxItemNameChars")
	}
}

func TestBodyBudgetInvariant(t *testing.T) {
	if got := 2*maxNoteBytes + maxOpEnvelopeBytes + 512; got > maxBody {
		t.Fatalf("2*maxNoteBytes + maxOpEnvelopeBytes + 512 = %d exceeds maxBody %d", got, maxBody)
	}
}

func TestCapsMatchTS(t *testing.T) {
	raw, err := os.ReadFile("../../web/src/caps.ts")
	if err != nil {
		t.Fatal(err)
	}
	re := regexp.MustCompile(`(?m)^export const (\w+) = (\d+);`)
	ts := map[string]int{}
	for _, m := range re.FindAllStringSubmatch(string(raw), -1) {
		n, err := strconv.Atoi(m[2])
		if err != nil {
			t.Fatalf("cap %s: bad value %q: %v", m[1], m[2], err)
		}
		ts[m[1]] = n
	}
	want := map[string]int{
		"maxItemsPerPerson":   maxItemsPerPerson,
		"maxMembersPerItem":   maxMembersPerItem,
		"maxItemNameChars":    maxItemNameChars,
		"maxDailyCount":       maxDailyCount,
		"maxWeeklyTotal":      maxWeeklyTotal,
		"maxDaysTarget":       maxDaysTarget,
		"maxEmojiBytes":       maxEmojiBytes,
		"maxNoteBytes":        maxNoteBytes,
		"maxOpEnvelopeBytes":  maxOpEnvelopeBytes,
		"exportLimit":         exportLimit,
		"exportWindowMinutes": exportWindowMinutes,
	}
	for name, v := range want {
		if got, ok := ts[name]; !ok || got != v {
			t.Errorf("caps.ts %s = %d (present %v), Go has %d", name, got, ok, v)
		}
	}
	if len(ts) != len(want) {
		t.Errorf("caps.ts exports %d numeric caps, Go checks %d", len(ts), len(want))
	}
}
