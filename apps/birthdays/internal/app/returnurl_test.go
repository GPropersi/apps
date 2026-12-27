package app

import (
	"strings"
	"testing"
)

func TestDateDetailURL(t *testing.T) {
	cases := []struct{ name, base, want string }{
		{"base with slash", "https://dates.example.com/", "https://dates.example.com/#/b/42"},
		{"no path", "https://dates.example.com", "https://dates.example.com/#/b/42"},
		{"query and fragment dropped", "https://dates.example.com/?a=1#x", "https://dates.example.com/#/b/42"},
		{"path kept", "https://dates.example.com/app/", "https://dates.example.com/app/#/b/42"},
		{"empty", "", ""},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := dateDetailURL(c.base, 42); got != c.want {
				t.Fatalf("dateDetailURL(%q) = %q, want %q", c.base, got, c.want)
			}
		})
	}
}

func TestReturnURLFromEnv(t *testing.T) {
	const host = "https://birthdays.example.test/"
	cases := []struct {
		name       string
		env        map[string]string
		wantValue  string
		wantReason string
	}{
		{"nothing configured", nil, "", "unset"},
		{"explicit wins over derived", map[string]string{"NOTIFS_RETURN_URL": "https://other.example.test/x", "APP_HOSTNAME": "birthdays", "PLATFORM_DOMAIN": "example.test"}, "https://other.example.test/x", ""},
		{"derived from host settings", map[string]string{"APP_HOSTNAME": "birthdays", "PLATFORM_DOMAIN": "example.test"}, host, ""},
		{"derived needs APP_HOSTNAME", map[string]string{"PLATFORM_DOMAIN": "example.test"}, "", "unset"},
		{"derived needs PLATFORM_DOMAIN", map[string]string{"APP_HOSTNAME": "birthdays"}, "", "unset"},
		{"empty values are unset", map[string]string{"APP_HOSTNAME": "", "PLATFORM_DOMAIN": "", "NOTIFS_RETURN_URL": ""}, "", "unset"},
		{"explicit not https", map[string]string{"NOTIFS_RETURN_URL": "http://birthdays.example.test/"}, "", "not_https"},
		{"explicit too long", map[string]string{"NOTIFS_RETURN_URL": host + strings.Repeat("a", 370)}, "", "too_long"},
		{"derived too long", map[string]string{"APP_HOSTNAME": "birthdays", "PLATFORM_DOMAIN": strings.Repeat("a", 400)}, "", "too_long"},
		{"explicit userinfo", map[string]string{"NOTIFS_RETURN_URL": "https://user:pw@birthdays.example.test/"}, "", "userinfo"},
		{"explicit port", map[string]string{"NOTIFS_RETURN_URL": "https://birthdays.example.test:8443/"}, "", "port"},
		{"derived port in app hostname", map[string]string{"APP_HOSTNAME": "birthdays:8443", "PLATFORM_DOMAIN": "example.test"}, "", "port"},
		{"derived port in domain", map[string]string{"APP_HOSTNAME": "birthdays", "PLATFORM_DOMAIN": "example.test:8443"}, "", "port"},
		{"derived userinfo", map[string]string{"APP_HOSTNAME": "us@er", "PLATFORM_DOMAIN": "example.test"}, "", "userinfo"},
		{"unparseable", map[string]string{"APP_HOSTNAME": "bad host", "PLATFORM_DOMAIN": "example.test"}, "", "unparseable"},
		{"derived hostname with a path", map[string]string{"APP_HOSTNAME": "evil.com/x", "PLATFORM_DOMAIN": "example.test"}, "", "unparseable"},
		{"derived hostname with a query", map[string]string{"APP_HOSTNAME": "evil.com?x", "PLATFORM_DOMAIN": "example.test"}, "", "unparseable"},
		{"derived hostname with a fragment", map[string]string{"APP_HOSTNAME": "evil.com#x", "PLATFORM_DOMAIN": "example.test"}, "", "unparseable"},
		{"derived hostname with a backslash", map[string]string{"APP_HOSTNAME": `evil.com\x`, "PLATFORM_DOMAIN": "example.test"}, "", "unparseable"},
		{"derived domain with a path", map[string]string{"APP_HOSTNAME": "birthdays", "PLATFORM_DOMAIN": "evil.com/x"}, "", "unparseable"},
		{"explicit empty port", map[string]string{"NOTIFS_RETURN_URL": "https://birthdays.example.test:/"}, "https://birthdays.example.test:/", ""},
		{"explicit uppercase scheme", map[string]string{"NOTIFS_RETURN_URL": "HTTPS://birthdays.example.test/"}, "HTTPS://birthdays.example.test/", ""},
		{"explicit query and fragment", map[string]string{"NOTIFS_RETURN_URL": "https://birthdays.example.test/?a=b#c"}, "https://birthdays.example.test/?a=b#c", ""},
		{"empty host", map[string]string{"NOTIFS_RETURN_URL": "https:///path"}, "", "empty_host"},
		{"exactly 400 chars accepted", map[string]string{"NOTIFS_RETURN_URL": host + strings.Repeat("a", 369)}, host + strings.Repeat("a", 369), ""},
		{"401 chars rejected", map[string]string{"NOTIFS_RETURN_URL": host + strings.Repeat("a", 370)}, "", "too_long"},
		{"normalized form too long", map[string]string{"NOTIFS_RETURN_URL": "https://birthdays.example.test/a" + strings.Repeat(" ", 360) + "b"}, "", "href_too_long"},
		{"any https domain is accepted", map[string]string{"NOTIFS_RETURN_URL": "https://birthdays.example.test"}, "https://birthdays.example.test", ""},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			value, reason := returnURLFromEnv(func(k string) string { return c.env[k] })
			if value != c.wantValue || reason != c.wantReason {
				t.Fatalf("returnURLFromEnv = (%q, %q), want (%q, %q)", value, reason, c.wantValue, c.wantReason)
			}
		})
	}
}
