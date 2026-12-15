package main

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

// domainRE is a portal-local copy of the status page's domain pattern. Unlike status, an empty domain is an error.
var domainRE = regexp.MustCompile(`^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$`)

// accessEnvFile is the portal's own copy of the Access settings; it never reads the wildcard access.env.
const accessEnvFile = "admin-access.env"

// ServeConfig is the environment-derived serve configuration.
type ServeConfig struct {
	AccessDir string
	Domain    string
	Addr      string
}

// def returns getenv(k), or d when it is empty.
func def(getenv func(string) string, k, d string) string {
	if v := getenv(k); v != "" {
		return v
	}
	return d
}

// LoadServeConfig reads PORTAL_ACCESS_DIR, PLATFORM_DOMAIN (required) and PORTAL_ADDR.
func LoadServeConfig(getenv func(string) string) (ServeConfig, error) {
	c := ServeConfig{
		AccessDir: def(getenv, "PORTAL_ACCESS_DIR", "/etc/platform/admin-portal"),
		Domain:    strings.ToLower(getenv("PLATFORM_DOMAIN")),
		Addr:      def(getenv, "PORTAL_ADDR", ":8080"),
	}
	if c.Domain == "" {
		return ServeConfig{}, errors.New("config: PLATFORM_DOMAIN is required")
	}
	if !domainRE.MatchString(c.Domain) {
		return ServeConfig{}, errors.New("config: PLATFORM_DOMAIN is not a valid domain")
	}
	return c, nil
}

// LoadAccessEnv reads ACCESS_TEAM_DOMAIN and ACCESS_AUD from <dir>/admin-access.env (strict KEY=VALUE lines). The
// error names a key or a line number, never a value.
func LoadAccessEnv(dir string) (team, aud string, err error) {
	b, err := os.ReadFile(filepath.Join(dir, accessEnvFile))
	if err != nil {
		return "", "", fmt.Errorf("%s: %w", accessEnvFile, err)
	}
	vals := map[string]string{}
	for i, line := range strings.Split(string(b), "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		k, v, ok := strings.Cut(line, "=")
		if !ok || (k != "ACCESS_TEAM_DOMAIN" && k != "ACCESS_AUD") {
			return "", "", fmt.Errorf("%s: line %d is not ACCESS_TEAM_DOMAIN=... or ACCESS_AUD=...", accessEnvFile, i+1)
		}
		if _, dup := vals[k]; dup {
			return "", "", fmt.Errorf("%s: line %d repeats %s", accessEnvFile, i+1, k)
		}
		vals[k] = strings.Trim(strings.TrimSpace(v), `"'`)
	}
	for _, k := range []string{"ACCESS_TEAM_DOMAIN", "ACCESS_AUD"} {
		if vals[k] == "" {
			return "", "", fmt.Errorf("%s: %s is missing", accessEnvFile, k)
		}
	}
	return vals["ACCESS_TEAM_DOMAIN"], vals["ACCESS_AUD"], nil
}
