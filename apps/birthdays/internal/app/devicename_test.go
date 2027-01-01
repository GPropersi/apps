package app

import (
	"maps"
	"os"
	"regexp"
	"testing"
)

// TestDeviceSystemsMatchWebOsName fails when deviceSystems and the systems osName in web/src/webpush-util.ts can return
// drift apart ("device" is osName's fallback, not a system).
func TestDeviceSystemsMatchWebOsName(t *testing.T) {
	src, err := os.ReadFile("../../web/src/webpush-util.ts")
	if err != nil {
		t.Fatal(err)
	}
	fn := regexp.MustCompile(`(?s)function osName\(.*?\n}\n`).Find(src)
	if fn == nil {
		t.Fatal("osName not found in webpush-util.ts")
	}
	web := map[string]bool{}
	for _, m := range regexp.MustCompile(`return "([^"]+)";`).FindAllSubmatch(fn, -1) {
		if string(m[1]) != "device" {
			web[string(m[1])] = true
		}
	}
	if len(web) == 0 || !maps.Equal(web, deviceSystems) {
		t.Fatalf("web osName systems %v != Go deviceSystems %v", web, deviceSystems)
	}
}

func TestDefaultDeviceName(t *testing.T) {
	for in, want := range map[string]string{
		"Safari on iPhone":  "iPhone",
		"Chrome on Windows": "Windows",
		"Firefox on macOS":  "macOS",
		"Edge on ChromeOS":  "ChromeOS",
		"Safari on device":  "Safari on device",
		"My phone":          "My phone",
		"Alerts on Toaster": "Alerts on Toaster",
		"iPhone":            "iPhone",
		"x on y on Linux":   "Linux",
	} {
		if got := DefaultDeviceName(in); got != want {
			t.Errorf("DefaultDeviceName(%q) = %q, want %q", in, got, want)
		}
	}
}
