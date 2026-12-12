package app

import (
	"strings"
	"time"
)

const maxZoneNameLen = 64

// validZone trims the IANA zone name and reports whether it is usable. It rejects an empty name, one longer than 64
// bytes and "Local" (time.LoadLocation accepts "" as UTC and "Local" as the host zone, neither is a person's zone), then
// accepts only a name time.LoadLocation resolves. Matching is case-sensitive. The trimmed name is what gets stored.
func validZone(name string) (string, bool) {
	name = strings.TrimSpace(name)
	if name == "" || len(name) > maxZoneNameLen || name == "Local" {
		return "", false
	}
	if _, err := time.LoadLocation(name); err != nil {
		return "", false
	}
	return name, true
}
