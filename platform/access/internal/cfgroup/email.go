package cfgroup

import (
	"errors"
	"net/mail"
	"strings"
	"unicode"
)

// ErrInvalidEmail is wrapped by every NormalizeEmail rejection.
var ErrInvalidEmail = errors.New("invalid email address")

// NormalizeEmail trims and lowercases one address and rejects anything that is not exactly one plain address. It is
// shared by the CLI and the portal.
func NormalizeEmail(in string) (string, error) {
	s := strings.ToLower(strings.TrimSpace(in))
	if s == "" {
		return "", errors.Join(ErrInvalidEmail, errors.New("empty"))
	}
	if len(s) > 254 {
		return "", errors.Join(ErrInvalidEmail, errors.New("longer than 254 characters"))
	}
	for _, r := range s {
		if unicode.IsSpace(r) || unicode.IsControl(r) || strings.ContainsRune(`<>",;`, r) {
			return "", errors.Join(ErrInvalidEmail, errors.New("contains a forbidden character"))
		}
	}
	if strings.Count(s, "@") != 1 {
		return "", errors.Join(ErrInvalidEmail, errors.New("must contain exactly one @"))
	}
	local, domain, _ := strings.Cut(s, "@")
	if local == "" || domain == "" {
		return "", errors.Join(ErrInvalidEmail, errors.New("empty local part or domain"))
	}
	if len(local) > 64 {
		return "", errors.Join(ErrInvalidEmail, errors.New("local part longer than 64 characters"))
	}
	if strings.Contains(local, "*") {
		return "", errors.Join(ErrInvalidEmail, errors.New("wildcards are not allowed"))
	}
	if strings.ContainsAny(domain, "[]*") || !strings.Contains(domain, ".") || strings.HasPrefix(domain, ".") ||
		strings.HasSuffix(domain, ".") || strings.Contains(domain, "..") {
		return "", errors.Join(ErrInvalidEmail, errors.New("domain must be a dotted hostname"))
	}
	addr, err := mail.ParseAddress(s)
	if err != nil || addr.Name != "" || addr.Address != s {
		return "", errors.Join(ErrInvalidEmail, errors.New("not a bare address"))
	}
	return s, nil
}
