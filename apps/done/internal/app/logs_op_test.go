package app

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"strings"
	"testing"
	"time"
)

func mustObject(t *testing.T, body string) object {
	t.Helper()
	var o object
	if err := json.Unmarshal([]byte(body), &o); err != nil {
		t.Fatalf("bad test body %q: %v", body, err)
	}
	return o
}

const okAdd = `{"v":1,"op_id":"abc-123_X","kind":"add","day":"2026-12-27","tapped_at":"2026-12-27T10:00:00Z"}`

func TestParseLogOpTable(t *testing.T) {
	longNote := strings.Repeat("a", maxNoteBytes+1)
	cases := []struct {
		name  string
		body  string
		field string // "" means valid
	}{
		{"add ok", okAdd, ""},
		{"remove ok", `{"v":1,"op_id":"a","kind":"remove","day":"2000-01-01","tapped_at":"2026-12-27T10:00:00.5-08:00"}`, ""},
		{"delta ok", `{"v":1,"op_id":"a","kind":"delta","day":"2026-12-27","tapped_at":"2026-12-27T10:00:00Z","delta":-999}`, ""},
		{"set_count zero ok", `{"v":1,"op_id":"a","kind":"set_count","day":"2026-12-27","tapped_at":"2026-12-27T10:00:00Z","count":0}`, ""},
		{"note ok", `{"v":1,"op_id":"a","kind":"note","day":"2026-12-27","tapped_at":"2026-12-27T10:00:00Z","note":"hi\nthere"}`, ""},
		{"note null ok", `{"v":1,"op_id":"a","kind":"note","day":"2026-12-27","tapped_at":"2026-12-27T10:00:00Z","note":null}`, ""},
		{"v absent", `{"op_id":"a","kind":"add","day":"2026-12-27","tapped_at":"2026-12-27T10:00:00Z"}`, "v"},
		{"v 2", `{"v":2,"op_id":"a","kind":"add","day":"2026-12-27","tapped_at":"2026-12-27T10:00:00Z"}`, "v"},
		{"v 0", `{"v":0,"op_id":"a","kind":"add","day":"2026-12-27","tapped_at":"2026-12-27T10:00:00Z"}`, "v"},
		{"v string", `{"v":"1","op_id":"a","kind":"add","day":"2026-12-27","tapped_at":"2026-12-27T10:00:00Z"}`, "v"},
		{"op_id empty", `{"v":1,"op_id":"","kind":"add","day":"2026-12-27","tapped_at":"2026-12-27T10:00:00Z"}`, "op_id"},
		{"op_id 65", `{"v":1,"op_id":"` + strings.Repeat("a", 65) + `","kind":"add","day":"2026-12-27","tapped_at":"2026-12-27T10:00:00Z"}`, "op_id"},
		{"op_id charset", `{"v":1,"op_id":"a b","kind":"add","day":"2026-12-27","tapped_at":"2026-12-27T10:00:00Z"}`, "op_id"},
		{"op_id null", `{"v":1,"op_id":null,"kind":"add","day":"2026-12-27","tapped_at":"2026-12-27T10:00:00Z"}`, "op_id"},
		{"kind unknown", `{"v":1,"op_id":"a","kind":"bump","day":"2026-12-27","tapped_at":"2026-12-27T10:00:00Z"}`, "kind"},
		{"kind absent", `{"v":1,"op_id":"a","day":"2026-12-27","tapped_at":"2026-12-27T10:00:00Z"}`, "kind"},
		{"day format", `{"v":1,"op_id":"a","kind":"add","day":"2026-1-2","tapped_at":"2026-12-27T10:00:00Z"}`, "day"},
		{"day impossible", `{"v":1,"op_id":"a","kind":"add","day":"2026-02-30","tapped_at":"2026-12-27T10:00:00Z"}`, "day"},
		{"day before min", `{"v":1,"op_id":"a","kind":"add","day":"1999-12-31","tapped_at":"2026-12-27T10:00:00Z"}`, "day"},
		{"tapped_at format", `{"v":1,"op_id":"a","kind":"add","day":"2026-12-27","tapped_at":"2026-12-27 10:00:00"}`, "tapped_at"},
		{"tapped_at too long", `{"v":1,"op_id":"a","kind":"add","day":"2026-12-27","tapped_at":"2026-12-27T10:00:00.` + strings.Repeat("1", 50) + `Z"}`, "tapped_at"},
		{"delta missing", `{"v":1,"op_id":"a","kind":"delta","day":"2026-12-27","tapped_at":"2026-12-27T10:00:00Z"}`, "delta"},
		{"delta zero", `{"v":1,"op_id":"a","kind":"delta","day":"2026-12-27","tapped_at":"2026-12-27T10:00:00Z","delta":0}`, "delta"},
		{"delta big", `{"v":1,"op_id":"a","kind":"delta","day":"2026-12-27","tapped_at":"2026-12-27T10:00:00Z","delta":1000}`, "delta"},
		{"delta float", `{"v":1,"op_id":"a","kind":"delta","day":"2026-12-27","tapped_at":"2026-12-27T10:00:00Z","delta":1.5}`, "delta"},
		{"count missing", `{"v":1,"op_id":"a","kind":"set_count","day":"2026-12-27","tapped_at":"2026-12-27T10:00:00Z"}`, "count"},
		{"count negative", `{"v":1,"op_id":"a","kind":"set_count","day":"2026-12-27","tapped_at":"2026-12-27T10:00:00Z","count":-1}`, "count"},
		{"count over", `{"v":1,"op_id":"a","kind":"set_count","day":"2026-12-27","tapped_at":"2026-12-27T10:00:00Z","count":1000}`, "count"},
		{"note missing", `{"v":1,"op_id":"a","kind":"note","day":"2026-12-27","tapped_at":"2026-12-27T10:00:00Z"}`, "note"},
		{"note too long", `{"v":1,"op_id":"a","kind":"note","day":"2026-12-27","tapped_at":"2026-12-27T10:00:00Z","note":"` + longNote + `"}`, "note"},
		{"note control", `{"v":1,"op_id":"a","kind":"note","day":"2026-12-27","tapped_at":"2026-12-27T10:00:00Z","note":"a\u0001"}`, "note"},
		{"note number", `{"v":1,"op_id":"a","kind":"note","day":"2026-12-27","tapped_at":"2026-12-27T10:00:00Z","note":5}`, "note"},
		{"count with add", `{"v":1,"op_id":"a","kind":"add","day":"2026-12-27","tapped_at":"2026-12-27T10:00:00Z","count":1}`, "count"},
		{"delta with set_count", `{"v":1,"op_id":"a","kind":"set_count","day":"2026-12-27","tapped_at":"2026-12-27T10:00:00Z","count":1,"delta":1}`, "delta"},
		{"note null with add", `{"v":1,"op_id":"a","kind":"add","day":"2026-12-27","tapped_at":"2026-12-27T10:00:00Z","note":null}`, "note"},
		{"first failure order", `{"v":1,"op_id":"","kind":"bump","day":"x","tapped_at":"x"}`, "op_id"},
		{"kind before day", `{"v":1,"op_id":"a","kind":"bump","day":"x","tapped_at":"x"}`, "kind"},
		{"day before tapped_at", `{"v":1,"op_id":"a","kind":"add","day":"x","tapped_at":"x"}`, "day"},
		{"tapped_at before kind key", `{"v":1,"op_id":"a","kind":"delta","day":"2026-12-27","tapped_at":"x","delta":0}`, "tapped_at"},
		{"kind key before stray", `{"v":1,"op_id":"a","kind":"delta","day":"2026-12-27","tapped_at":"2026-12-27T10:00:00Z","delta":0,"count":1}`, "delta"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			op, field, ok := parseLogOp(mustObject(t, c.body))
			if c.field == "" {
				if !ok || field != "" || op.Kind == 0 {
					t.Fatalf("want valid, got ok=%v field=%q", ok, field)
				}
				return
			}
			if ok || field != c.field {
				t.Fatalf("want field %q, got ok=%v field=%q", c.field, ok, field)
			}
		})
	}
}

func TestParseLogOpValues(t *testing.T) {
	op, _, ok := parseLogOp(mustObject(t, `{"v":1,"op_id":"a","kind":"note","day":"2026-12-27","tapped_at":"2026-12-27T10:00:00Z","note":""}`))
	if !ok || op.Note.Valid {
		t.Fatalf("empty note must be NULL, ok=%v valid=%v", ok, op.Note.Valid)
	}
	nullOp, _, ok := parseLogOp(mustObject(t, `{"v":1,"op_id":"a","kind":"note","day":"2026-12-27","tapped_at":"2026-12-27T10:00:00Z","note":null}`))
	if !ok || nullOp.Note != op.Note {
		t.Fatalf("empty and null notes must parse equal")
	}
	if !bytes.Equal(opHash(op), opHash(nullOp)) {
		t.Fatalf("empty and null notes must hash equal")
	}
}

func mustOp(t *testing.T, body string) logOp {
	t.Helper()
	op, field, ok := parseLogOp(mustObject(t, body))
	if !ok {
		t.Fatalf("invalid op %q (field %q)", body, field)
	}
	return op
}

// TestOpHashGolden pins the frozen canonical encoding: persisted outboxes replay across deploys.
func TestOpHashGolden(t *testing.T) {
	op := mustOp(t, `{"v":1,"op_id":"a","kind":"delta","day":"2026-12-27","tapped_at":"2026-12-27T10:00:00Z","delta":2}`)
	const want = "2d5e5a79f5111fe80ff9c4f193b1a4bac3421d0bb9b77de1df4d7aef90bad17c"
	if got := hex.EncodeToString(opHash(op)); got != want {
		t.Fatalf("hash %s, want %s", got, want)
	}
}

func TestParseLogOpBoundaries(t *testing.T) {
	head := `{"v":1,"op_id":"` + strings.Repeat("a", 64) + `","kind":"`
	tail := `"day":"2026-12-27","tapped_at":"2026-12-27T10:00:00Z"`
	valid := []string{
		head + `delta",` + tail + `,"delta":999}`,
		head + `set_count",` + tail + `,"count":999}`,
		head + `note",` + tail + `,"note":"` + strings.Repeat("a", maxNoteBytes) + `"}`,
		head + `note",` + tail + `,"note":"null"}`,
	}
	for _, b := range valid {
		if _, field, ok := parseLogOp(mustObject(t, b)); !ok {
			t.Errorf("want valid, rejected at %q: %.120s", field, b)
		}
	}
	str, _, _ := parseLogOp(mustObject(t, valid[3]))
	if !str.Note.Valid || str.Note.String != "null" {
		t.Errorf("the string \"null\" must stay a note")
	}
	invalid := []string{
		head + `set_count",` + tail + `,"count":999,"note":"x"}`,
		head + `note",` + tail + `,"note":"x","count":1}`,
		head + `note",` + tail + `,"note":"` + strings.Repeat("é", maxNoteBytes/2+1) + `"}`,
	}
	for _, b := range invalid {
		if _, _, ok := parseLogOp(mustObject(t, b)); ok {
			t.Errorf("want invalid: %.120s", b)
		}
	}
}

func TestOpHash(t *testing.T) {
	base := mustOp(t, `{"v":1,"op_id":"a","kind":"delta","day":"2026-12-27","tapped_at":"2026-12-27T10:00:00Z","delta":2}`)
	if got := len(opHash(base)); got != 32 {
		t.Fatalf("hash length %d", got)
	}
	same := []string{
		`{ "delta" : 2, "tapped_at":"2026-12-27T10:00:00Z", "day":"2026-12-27", "kind":"delta", "op_id":"a", "v":1 }`,
		`{"v":1,"op_id":"other","kind":"delta","day":"2026-12-27","tapped_at":"2026-12-27T10:00:00Z","delta":2}`,
		`{"v":1,"op_id":"a","kind":"delta","day":"2026-12-27","tapped_at":"2026-12-27T02:00:00-08:00","delta":2}`,
		`{"v":1,"op_id":"a","kind":"delta","day":"2026-12-27","tapped_at":"2026-12-27T10:00:00.000Z","delta":2}`,
	}
	for _, b := range same {
		if !bytes.Equal(opHash(base), opHash(mustOp(t, b))) {
			t.Errorf("hash differs for equivalent body %s", b)
		}
	}
	diff := []string{
		`{"v":1,"op_id":"a","kind":"delta","day":"2026-12-26","tapped_at":"2026-12-27T10:00:00Z","delta":2}`,
		`{"v":1,"op_id":"a","kind":"delta","day":"2026-12-27","tapped_at":"2026-12-27T10:00:01Z","delta":2}`,
		`{"v":1,"op_id":"a","kind":"delta","day":"2026-12-27","tapped_at":"2026-12-27T10:00:00Z","delta":3}`,
		`{"v":1,"op_id":"a","kind":"set_count","day":"2026-12-27","tapped_at":"2026-12-27T10:00:00Z","count":2}`,
	}
	for _, b := range diff {
		if bytes.Equal(opHash(base), opHash(mustOp(t, b))) {
			t.Errorf("hash equal for different body %s", b)
		}
	}
	n1 := mustOp(t, `{"v":1,"op_id":"a","kind":"note","day":"2026-12-27","tapped_at":"2026-12-27T10:00:00Z","note":"x"}`)
	n2 := mustOp(t, `{"v":1,"op_id":"a","kind":"note","day":"2026-12-27","tapped_at":"2026-12-27T10:00:00Z","note":"y"}`)
	n3 := mustOp(t, `{"v":1,"op_id":"a","kind":"note","day":"2026-12-27","tapped_at":"2026-12-27T10:00:00Z","note":null}`)
	if bytes.Equal(opHash(n1), opHash(n2)) || bytes.Equal(opHash(n1), opHash(n3)) {
		t.Errorf("note changes must change the hash")
	}
	add := mustOp(t, okAdd)
	rem := mustOp(t, strings.Replace(okAdd, `"add"`, `"remove"`, 1))
	if bytes.Equal(opHash(add), opHash(rem)) {
		t.Errorf("kind change must change the hash")
	}
}

// TestOpEnvelopeBudget measures the worst-case encoded op without a note for each kind and holds it to
// maxOpEnvelopeBytes (the measured budget of the op envelope).
func TestOpEnvelopeBudget(t *testing.T) {
	opID := strings.Repeat("a", maxOpIDLen)
	prefix := "2026-12-27T10:00:00."
	suffix := "+05:30"
	tapped := prefix + strings.Repeat("1", maxTappedAtLen-len(prefix)-len(suffix)) + suffix
	if len(tapped) != maxTappedAtLen {
		t.Fatalf("tapped_at is %d bytes", len(tapped))
	}
	if _, err := time.Parse(time.RFC3339Nano, tapped); err != nil {
		t.Fatalf("worst-case tapped_at does not parse: %v", err)
	}
	kindKeys := map[string]string{
		"add":       "",
		"remove":    "",
		"delta":     `,"delta":-999`,
		"set_count": `,"count":999`,
		"note":      `,"note":""`,
	}
	maxLen := 0
	for kind, extra := range kindKeys {
		body := `{"v":1,"op_id":"` + opID + `","kind":"` + kind + `","day":"2026-12-27","tapped_at":"` + tapped + `"` + extra + `}`
		if _, field, ok := parseLogOp(mustObject(t, body)); !ok {
			t.Fatalf("%s worst case rejected at %q", kind, field)
		}
		maxLen = max(maxLen, len(body))
	}
	if maxLen > maxOpEnvelopeBytes {
		t.Fatalf("worst-case op envelope %d bytes exceeds maxOpEnvelopeBytes %d", maxLen, maxOpEnvelopeBytes)
	}
}
