package app

import "strings"

// deviceSystems are the system names the web's automatic "<Browser> on <System>" label ends with (osName in
// web/src/webpush-util.ts); migration 00013 backfills with the same list.
var deviceSystems = map[string]bool{"iPhone": true, "iPad": true, "Android": true, "Windows": true, "macOS": true,
	"ChromeOS": true, "Linux": true}

// DefaultDeviceName is the name a new device starts with: the system part of the automatic label ("Safari on iPhone"
// gives "iPhone"). A label with no known system ("Safari on device", anything typed by hand) is used whole.
func DefaultDeviceName(device string) string {
	i := strings.LastIndex(device, " on ")
	if i < 0 {
		return device
	}
	if system := device[i+len(" on "):]; deviceSystems[system] {
		return system
	}
	return device
}
