package platform

// The two names the template's access.go takes from its config.go. test_go.sh copies this file next to a copy of access.go
// (internal/accessclient/) for the run, so the real NewAccessVerifier is exercised without the template's other files.

import "regexp"

var teamRE = regexp.MustCompile(`^[a-z0-9-]+\.cloudflareaccess\.com$`)

type ConfigError struct {
	Key     string
	Problem string
}

func (e *ConfigError) Error() string { return "config: " + e.Key + " " + e.Problem }
