package platform

import (
	"crypto/ecdh"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"net/http"
	"net/url"
	"strings"
	"unicode"
	"unicode/utf8"
)

const (
	// EndpointFingerprintLen is the length of EndpointFingerprint's output in hex characters.
	EndpointFingerprintLen = 32

	maxPushEndpointLen = 2048
	maxDeviceLabelLen  = 32
	pushAuthLen        = 16
)

var (
	// ErrInvalidPushEndpoint: the subscription endpoint fails the hub's push-service rules.
	ErrInvalidPushEndpoint = errors.New("platform: invalid web push endpoint")
	// ErrInvalidPushKeys: the p256dh or auth key is malformed.
	ErrInvalidPushKeys = errors.New("platform: invalid web push subscription keys")
	// ErrInvalidDeviceLabel: the device label is empty, too long or has a non-printable rune.
	ErrInvalidDeviceLabel = errors.New("platform: invalid device label")
)

// WebPushSubscription is the browser's PushSubscription as the app receives it: the push-service endpoint and the
// base64url p256dh and auth keys.
type WebPushSubscription struct{ Endpoint, P256DH, Auth string }

// ValidPushEndpoint reports nil or ErrInvalidPushEndpoint. It mirrors delivery-api's webpush.CheckEndpoint plus the
// registry length check in validateWebpushFields: https only, at most 2048 bytes, no userinfo, no fragment, no "%" in
// the host or authority, port empty or 443, a non-empty path or query, and a host that is exactly fcm.googleapis.com or
// updates.push.services.mozilla.com, or a strict subdomain of push.apple.com or notify.windows.com. IP literals and
// internal hosts fail the allowlist, exactly as on the hub.
func ValidPushEndpoint(endpoint string) error {
	if len(endpoint) > maxPushEndpointLen || strings.Contains(endpoint, "#") {
		return ErrInvalidPushEndpoint
	}
	u, err := url.Parse(endpoint)
	if err != nil || u.Scheme != "https" || u.User != nil {
		return ErrInvalidPushEndpoint
	}
	if strings.Contains(u.Host, "%") {
		return ErrInvalidPushEndpoint
	}
	if p := u.Port(); p != "" && p != "443" {
		return ErrInvalidPushEndpoint
	}
	if u.Path == "" && u.RawQuery == "" {
		return ErrInvalidPushEndpoint
	}
	host := asciiLower(u.Hostname())
	if host == "" || strings.HasSuffix(host, ".") {
		return ErrInvalidPushEndpoint
	}
	for i := 0; i < len(host); i++ {
		c := host[i]
		if !(c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '.' || c == '-' || c == ':') {
			return ErrInvalidPushEndpoint
		}
	}
	if host == "fcm.googleapis.com" || host == "updates.push.services.mozilla.com" ||
		pushSubdomain(host, "push.apple.com") || pushSubdomain(host, "notify.windows.com") {
		return nil
	}
	return ErrInvalidPushEndpoint
}

// asciiLower lowercases ASCII letters only, so a non-ASCII rune is never folded into an allowed one.
func asciiLower(s string) string {
	b := []byte(s)
	for i, c := range b {
		if c >= 'A' && c <= 'Z' {
			b[i] = c + ('a' - 'A')
		}
	}
	return string(b)
}

// pushSubdomain reports whether host is a strict subdomain of suffix with a clean, non-empty prefix.
func pushSubdomain(host, suffix string) bool {
	prefix, ok := strings.CutSuffix(host, "."+suffix)
	return ok && prefix != "" && !strings.HasPrefix(prefix, ".") && !strings.HasSuffix(prefix, ".") && !strings.Contains(prefix, "..")
}

// ValidWebPushSubscription checks the endpoint first (ErrInvalidPushEndpoint), then the keys (ErrInvalidPushKeys). The
// key rules follow delivery-api's webpush.ParseSubscriptionKeys: no CR or LF, at most two trailing "=" stripped, strict
// unpadded base64url, p256dh a valid uncompressed P-256 point, auth exactly 16 bytes.
func ValidWebPushSubscription(s WebPushSubscription) error {
	if err := ValidPushEndpoint(s.Endpoint); err != nil {
		return err
	}
	p, ok := decodePushKey(s.P256DH)
	if !ok {
		return ErrInvalidPushKeys
	}
	if _, err := ecdh.P256().NewPublicKey(p); err != nil {
		return ErrInvalidPushKeys
	}
	a, ok := decodePushKey(s.Auth)
	if !ok || len(a) != pushAuthLen {
		return ErrInvalidPushKeys
	}
	return nil
}

func decodePushKey(s string) ([]byte, bool) {
	if strings.ContainsAny(s, "\r\n") {
		return nil, false
	}
	for i := 0; i < 2 && strings.HasSuffix(s, "="); i++ {
		s = s[:len(s)-1]
	}
	b, err := base64.RawURLEncoding.Strict().DecodeString(s)
	return b, err == nil
}

// CleanDeviceLabel trims the label and requires 1-32 printable runes. It is delivery-api's validDeviceLabel applied after
// trimming, so the result always passes the hub's "equal to its trimmed form" rule. An invalid label is refused, never
// truncated.
func CleanDeviceLabel(raw string) (string, error) {
	label := strings.TrimSpace(raw)
	if n := utf8.RuneCountInString(label); n < 1 || n > maxDeviceLabelLen {
		return "", ErrInvalidDeviceLabel
	}
	for _, r := range label {
		if !unicode.IsPrint(r) {
			return "", ErrInvalidDeviceLabel
		}
	}
	return label, nil
}

// EndpointFingerprint is the first 16 bytes of the endpoint's SHA-256 as 32 lowercase hex characters, a stable device
// identifier that never stores or logs the endpoint itself.
func EndpointFingerprint(endpoint string) string {
	sum := sha256.Sum256([]byte(endpoint))
	return hex.EncodeToString(sum[:16])
}

// WebPushInput builds the delivery-api registration body for one browser device. The caller passes a device already
// cleaned by CleanDeviceLabel and a subscription already accepted by ValidWebPushSubscription.
func WebPushInput(device string, s WebPushSubscription) PersonalDestinationInput {
	return PersonalDestinationInput{
		Label:   device,
		Type:    "webpush",
		Config:  map[string]string{"device": device},
		Secrets: map[string]string{"endpoint": s.Endpoint, "p256dh": s.P256DH, "auth": s.Auth},
	}
}

const (
	// MsgOldHubWebPushType is the exact 400 text of an old hub that does not know the webpush type.
	MsgOldHubWebPushType = "type must be discord or webhook"
	// MsgPersonalLimit is the exact 409 text when the person has reached the personal destination limit.
	MsgPersonalLimit = "personal destination limit reached"
)

// WebPushRegisterFailure is the outcome class of a failed webpush registration. The zero value is Unavailable (fail
// closed).
type WebPushRegisterFailure int

const (
	WebPushRegisterUnavailable WebPushRegisterFailure = iota
	WebPushRegisterDisabled
	WebPushRegisterInvalidEndpoint
	WebPushRegisterLimit
)

// String is the stable wire name of the failure; an unknown value is "unavailable".
func (f WebPushRegisterFailure) String() string {
	switch f {
	case WebPushRegisterDisabled:
		return "disabled"
	case WebPushRegisterInvalidEndpoint:
		return "invalid_endpoint"
	case WebPushRegisterLimit:
		return "limit"
	default:
		return "unavailable"
	}
}

// ClassifyWebPushRegister maps the error CreatePersonalDestination returned for a webpush type. The first matching
// rule wins: 422 is disabled; 400 with exactly MsgOldHubWebPushType is disabled (old hub); any other 400 is
// invalid_endpoint; 409 with exactly MsgPersonalLimit is limit; everything else, including nil, is unavailable.
func ClassifyWebPushRegister(err error) WebPushRegisterFailure {
	var ne *NotifsError
	if err == nil || !errors.As(err, &ne) {
		return WebPushRegisterUnavailable
	}
	switch {
	case ne.Status == http.StatusUnprocessableEntity:
		return WebPushRegisterDisabled
	case ne.Status == http.StatusBadRequest && ne.Message == MsgOldHubWebPushType:
		return WebPushRegisterDisabled
	case ne.Status == http.StatusBadRequest:
		return WebPushRegisterInvalidEndpoint
	case ne.Status == http.StatusConflict && ne.Message == MsgPersonalLimit:
		return WebPushRegisterLimit
	default:
		return WebPushRegisterUnavailable
	}
}
