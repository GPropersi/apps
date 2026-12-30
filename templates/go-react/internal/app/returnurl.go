package app

import (
	"net/url"
	"strings"
)

// maxReturnURLLen mirrors RETURN_URL_MAX_LENGTH in the 4irl-notifs setup page (validatedReturnUrl).
const maxReturnURLLen = 400

// labelRejection returns the rejection reason for an APP_HOSTNAME or PLATFORM_DOMAIN part, or "" when it is acceptable.
func labelRejection(part string) string {
	if strings.Contains(part, ":") {
		return "port" // "host:8443.domain" does not parse; it is a port in the wrong place
	}
	if strings.ContainsAny(part, "/?#\\") {
		return "unparseable" // would reshape the URL (path, query or fragment) instead of naming a host
	}
	return ""
}

// returnURLFromEnv resolves the app's public link: NOTIFS_RETURN_URL if set, else https://<APP_HOSTNAME>.<PLATFORM_DOMAIN>/
// when both are set, else nothing. The final value is checked for well-formedness only (the setup page enforces the
// allowed domain). It returns the value and a reason: reason is "" when the value is accepted, otherwise the value is ""
// and reason names the rejection class (never the raw value, which could carry userinfo).
func returnURLFromEnv(getenv func(string) string) (value, reason string) {
	raw := getenv("NOTIFS_RETURN_URL")
	if raw == "" {
		host, domain := getenv("APP_HOSTNAME"), getenv("PLATFORM_DOMAIN")
		if host == "" || domain == "" {
			return "", "unset"
		}
		for _, part := range []string{host, domain} {
			if reason := labelRejection(part); reason != "" {
				return "", reason
			}
		}
		raw = "https://" + host + "." + domain + "/"
	}
	if len(raw) > maxReturnURLLen {
		return "", "too_long"
	}
	u, err := url.Parse(raw)
	if err != nil {
		return "", "unparseable"
	}
	switch {
	case u.Scheme != "https":
		return "", "not_https"
	case u.Hostname() == "":
		return "", "empty_host"
	case u.User != nil:
		return "", "userinfo"
	case u.Port() != "":
		return "", "port"
	case len(u.String()) > maxReturnURLLen:
		return "", "href_too_long"
	}
	return raw, ""
}
