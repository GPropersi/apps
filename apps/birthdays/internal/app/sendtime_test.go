package app

import (
	"strings"
	"testing"
)

func TestValidZone(t *testing.T) {
	for in, want := range map[string]string{
		"America/New_York": "America/New_York", "UTC": "UTC", "Etc/UTC": "Etc/UTC", " Asia/Tokyo ": "Asia/Tokyo",
	} {
		got, ok := validZone(in)
		if !ok || got != want {
			t.Errorf("validZone(%q) = %q, %v; want %q, true", in, got, ok, want)
		}
	}
	for _, in := range []string{"", "   ", "Local", "Mars/Phobos", "america/los_angeles", "../etc/passwd", "UTC\x00", strings.Repeat("a", 65)} {
		if got, ok := validZone(in); ok {
			t.Errorf("validZone(%q) = %q, true; want rejection", in, got)
		}
	}
}
