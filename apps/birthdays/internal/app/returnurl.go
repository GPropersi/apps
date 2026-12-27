package app

import (
	"net/url"
	"strconv"
	"strings"
)

// dateDetailURL is the click URL of a reminder: the base with its query and fragment dropped, an empty path set to "/",
// and the SPA detail route "#/b/<id>" appended. An empty or unparseable base gives "" (no click URL).
func dateDetailURL(base string, birthdayID int64) string {
	if base == "" {
		return ""
	}
	u, err := url.Parse(base)
	if err != nil {
		return ""
	}
	u.RawQuery = ""
	u.Fragment = ""
	u.RawFragment = ""
	if u.Path == "" {
		u.Path = "/"
	}
	return u.String() + "#/b/" + strconv.FormatInt(birthdayID, 10)
}

// maxReturnURLLen mirrors RETURN_URL_MAX_LENGTH in the 4irl-notifs setup page (validatedReturnUrl).
const maxReturnURLLen = 400

// returnURLFromEnv resolves the setup-page return link: NOTIFS_RETURN_URL if set, else https://<APP_HOSTNAME>.<PLATFORM_DOMAIN>/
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
		if strings.Contains(host, ":") {
			return "", "port" // "host:8443.domain" does not parse; it is a port in the wrong place
		}
		if strings.ContainsAny(host, "/?#\\") {
			return "", "unparseable" // would reshape the URL (path, query or fragment) instead of naming a host
		}
		if strings.Contains(domain, ":") {
			return "", "port"
		}
		if strings.ContainsAny(domain, "/?#\\") {
			return "", "unparseable"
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
