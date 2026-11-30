package app

import "regexp"

// targetHostLabel is the app label the birthdays app is moving to (dates.<PLATFORM_DOMAIN>).
const targetHostLabel = "dates"

var (
	targetAppLabelRE = regexp.MustCompile(`^[a-z][a-z0-9-]{1,30}$`)
	targetDomainRE   = regexp.MustCompile(`^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$`)
)

// targetHostFromEnv returns the new-address host for the move banner, computed from config only (never the request Host).
// It fails closed: it returns "" unless PLATFORM_DOMAIN is a valid lower-case domain (two or more labels, at most 253
// chars) and APP_HOSTNAME is a valid label other than the target label itself.
func targetHostFromEnv(getenv func(string) string) string {
	host, domain := getenv("APP_HOSTNAME"), getenv("PLATFORM_DOMAIN")
	if !targetAppLabelRE.MatchString(host) || host == targetHostLabel {
		return ""
	}
	if len(domain) > 253 || !targetDomainRE.MatchString(domain) {
		return ""
	}
	return targetHostLabel + "." + domain
}
