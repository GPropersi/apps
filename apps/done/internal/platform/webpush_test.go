package platform

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"regexp"
	"strings"
	"testing"
)

type webpushContract struct {
	Endpoints []struct {
		Endpoint string `json:"endpoint"`
		Accepted bool   `json:"accepted"`
	} `json:"endpoints"`
	GoodP256DH  string `json:"good_p256dh"`
	GoodAuth    string `json:"good_auth"`
	Fingerprint struct {
		Endpoint string `json:"endpoint"`
		Want     string `json:"want"`
	} `json:"fingerprint"`
	KeyEnabledBody        string          `json:"key_enabled_body"`
	KeyEnabledPublicKey   string          `json:"key_enabled_public_key"`
	KeyDisabledBody       string          `json:"key_disabled_body"`
	KeyOldHubStatuses     []int           `json:"key_old_hub_statuses"`
	RegisterOldHub400     string          `json:"register_old_hub_400_error"`
	RegisterUnwired422    string          `json:"register_unwired_422_error"`
	RegisterLimit409      string          `json:"register_limit_409_error"`
	LookupRowUnwired      json.RawMessage `json:"lookup_row_unwired"`
	LookupRowWiredEnabled bool            `json:"lookup_row_wired_enabled"`
	DisplayURLAccepted    string          `json:"display_url_accepted"`
}

func loadWebPushContract(t *testing.T) webpushContract {
	t.Helper()
	b, err := os.ReadFile("testdata/webpush-contract.json")
	if err != nil {
		t.Fatal(err)
	}
	var c webpushContract
	if err := json.Unmarshal(b, &c); err != nil {
		t.Fatal(err)
	}
	return c
}

func TestValidPushEndpointFixture(t *testing.T) {
	c := loadWebPushContract(t)
	var checked int
	for _, row := range c.Endpoints {
		checked++
		err := ValidPushEndpoint(row.Endpoint)
		if row.Accepted && err != nil {
			t.Errorf("%q: want accepted, got %v", row.Endpoint, err)
		}
		if !row.Accepted && !errors.Is(err, ErrInvalidPushEndpoint) {
			t.Errorf("%q: want ErrInvalidPushEndpoint, got %v", row.Endpoint, err)
		}
	}
	if checked != 10 {
		t.Fatalf("checked %d fixture endpoints, want 10", checked)
	}
}

func TestValidPushEndpointExtras(t *testing.T) {
	long := "https://fcm.googleapis.com/" + strings.Repeat("a", 2048)
	tests := []struct {
		name     string
		endpoint string
		ok       bool
	}{
		{"explicit 443", "https://fcm.googleapis.com:443/fcm/send/x", true},
		{"slash path", "https://fcm.googleapis.com/", true},
		{"query only", "https://fcm.googleapis.com?x=1", true},
		{"apple subdomain", "https://a.b.push.apple.com/x", true},
		{"fragment", "https://fcm.googleapis.com/fcm/send/x#f", false},
		{"percent in host", "https://fcm.googleapis.com%2e/x", false},
		{"userinfo", "https://user@fcm.googleapis.com/x", false},
		{"trailing dot", "https://fcm.googleapis.com./x", false},
		{"suffix without dot", "https://evilpush.apple.com/x", false},
		{"double dot", "https://a..b.push.apple.com/x", false},
		{"too long", long, false},
		{"empty", "", false},
		{"uppercase host not allowlisted exact", "https://FCM.googleapis.com/x", true},
		{"non-ascii host", "https://fcm.googleapis.cöm/x", false},
	}
	for _, tt := range tests {
		err := ValidPushEndpoint(tt.endpoint)
		if tt.ok && err != nil {
			t.Errorf("%s: want accepted, got %v", tt.name, err)
		}
		if !tt.ok && !errors.Is(err, ErrInvalidPushEndpoint) {
			t.Errorf("%s: want ErrInvalidPushEndpoint, got %v", tt.name, err)
		}
	}
}

func TestEndpointFingerprint(t *testing.T) {
	c := loadWebPushContract(t)
	if got := EndpointFingerprint(c.Fingerprint.Endpoint); got != c.Fingerprint.Want {
		t.Fatalf("fingerprint %q, want %q", got, c.Fingerprint.Want)
	}
	re := regexp.MustCompile(`^[0-9a-f]{32}$`)
	for _, in := range []string{"", "https://fcm.googleapis.com/ü漢字", "x"} {
		got := EndpointFingerprint(in)
		if !re.MatchString(got) || len(got) != EndpointFingerprintLen {
			t.Errorf("fingerprint of %q = %q", in, got)
		}
	}
}

func TestValidWebPushSubscription(t *testing.T) {
	c := loadWebPushContract(t)
	good := c.Endpoints[0].Endpoint
	sub := func(p, a string) WebPushSubscription {
		return WebPushSubscription{Endpoint: good, P256DH: p, Auth: a}
	}
	if err := ValidWebPushSubscription(sub(c.GoodP256DH, c.GoodAuth)); err != nil {
		t.Fatalf("good pair: %v", err)
	}
	raw, err := base64.RawURLEncoding.DecodeString(c.GoodP256DH)
	if err != nil {
		t.Fatal(err)
	}
	offCurve := append([]byte{}, raw...)
	offCurve[64] ^= 0x01
	std := strings.NewReplacer("-", "+", "_", "/")
	badKeys := []struct {
		name, p, a string
	}{
		{"third =", c.GoodP256DH, c.GoodAuth + "==="},
		{"std alphabet p256dh", std.Replace(base64.StdEncoding.EncodeToString(raw)), c.GoodAuth},
		{"newline", c.GoodP256DH[:10] + "\n" + c.GoodP256DH[10:], c.GoodAuth},
		{"64 byte p256dh", base64.RawURLEncoding.EncodeToString(raw[:64]), c.GoodAuth},
		{"off curve", base64.RawURLEncoding.EncodeToString(offCurve), c.GoodAuth},
		{"auth 15", c.GoodP256DH, base64.RawURLEncoding.EncodeToString(make([]byte, 15))},
		{"auth 17", c.GoodP256DH, base64.RawURLEncoding.EncodeToString(make([]byte, 17))},
		{"empty", "", ""},
	}
	for _, tt := range badKeys {
		if err := ValidWebPushSubscription(sub(tt.p, tt.a)); !errors.Is(err, ErrInvalidPushKeys) {
			t.Errorf("%s: want ErrInvalidPushKeys, got %v", tt.name, err)
		}
	}
	// "+" and "/" must be rejected in the standard alphabet; use bytes that produce them.
	stdAuth := base64.StdEncoding.EncodeToString([]byte{0xfb, 0xff, 0xfe, 0xfb, 0xff, 0xfe, 0xfb, 0xff, 0xfe, 0xfb, 0xff, 0xfe, 0xfb, 0xff, 0xfe, 0xfb})
	if !strings.ContainsAny(stdAuth, "+/") {
		t.Fatal("test bytes should hit the std alphabet")
	}
	if err := ValidWebPushSubscription(sub(c.GoodP256DH, stdAuth)); !errors.Is(err, ErrInvalidPushKeys) {
		t.Errorf("std alphabet auth: got %v", err)
	}
	// Up to two trailing "=" are stripped; a 16-byte auth has 2 chars of padding in std base64.
	for _, pad := range []string{"=", "=="} {
		if err := ValidWebPushSubscription(sub(c.GoodP256DH, c.GoodAuth+pad)); err != nil {
			t.Errorf("auth with %q: %v", pad, err)
		}
	}
	if err := ValidWebPushSubscription(WebPushSubscription{Endpoint: "http://x", P256DH: "bad", Auth: "bad"}); !errors.Is(err, ErrInvalidPushEndpoint) {
		t.Errorf("endpoint is checked first, got %v", err)
	}
}

func TestCleanDeviceLabel(t *testing.T) {
	ok := []struct{ in, want string }{
		{"  iPhone ", "iPhone"},
		{strings.Repeat("é", 32), strings.Repeat("é", 32)},
		{strings.Repeat("漢", 32), strings.Repeat("漢", 32)},
		{"my phone", "my phone"},
	}
	for _, tt := range ok {
		got, err := CleanDeviceLabel(tt.in)
		if err != nil || got != tt.want {
			t.Errorf("%q: got %q, %v", tt.in, got, err)
		}
	}
	for _, in := range []string{"", "   ", strings.Repeat("a", 33), "a\tb", "a\x00b", "a\nb"} {
		if got, err := CleanDeviceLabel(in); !errors.Is(err, ErrInvalidDeviceLabel) || got != "" {
			t.Errorf("%q: got %q, %v", in, got, err)
		}
	}
}

func TestWebPushInput(t *testing.T) {
	in := WebPushInput("iPhone", WebPushSubscription{Endpoint: "e", P256DH: "p", Auth: "a"})
	if in.Label != "iPhone" || in.Type != "webpush" || len(in.Config) != 1 || in.Config["device"] != "iPhone" {
		t.Fatalf("input: %+v", in)
	}
	if len(in.Secrets) != 3 || in.Secrets["endpoint"] != "e" || in.Secrets["p256dh"] != "p" || in.Secrets["auth"] != "a" {
		t.Fatalf("secrets: %+v", in.Secrets)
	}
}

func TestClassifyWebPushRegister(t *testing.T) {
	c := loadWebPushContract(t)
	if c.RegisterOldHub400 != MsgOldHubWebPushType || c.RegisterLimit409 != MsgPersonalLimit {
		t.Fatalf("constants drifted from the fixture: %q %q", c.RegisterOldHub400, c.RegisterLimit409)
	}
	ne := func(status int, msg string) error { return &NotifsError{Status: status, Message: msg} }
	cases := []struct {
		name string
		err  error
		want WebPushRegisterFailure
	}{
		{"422", ne(422, c.RegisterUnwired422), WebPushRegisterDisabled},
		{"400 old hub", ne(400, c.RegisterOldHub400), WebPushRegisterDisabled},
		{"400 old hub plus suffix", ne(400, c.RegisterOldHub400+" x"), WebPushRegisterInvalidEndpoint},
		{"400 invalid endpoint", ne(400, "invalid secrets.endpoint"), WebPushRegisterInvalidEndpoint},
		{"400 empty text", ne(400, ""), WebPushRegisterInvalidEndpoint},
		{"409 limit", ne(409, c.RegisterLimit409), WebPushRegisterLimit},
		{"409 disabled by operator", ne(409, "personal destination disabled by the operator"), WebPushRegisterUnavailable},
		{"401", ne(401, "unauthorized"), WebPushRegisterUnavailable},
		{"403", ne(403, "forbidden"), WebPushRegisterUnavailable},
		{"404", ne(404, "not found"), WebPushRegisterUnavailable},
		{"500", ne(500, "boom"), WebPushRegisterUnavailable},
		{"503", ne(503, "down"), WebPushRegisterUnavailable},
		{"wrapped retryable", fmt.Errorf("%w: notifs create: network", ErrNotifsRetryable), WebPushRegisterUnavailable},
		{"unconfigured", ErrNotifsUnconfigured, WebPushRegisterUnavailable},
		{"non-notifs", errors.New("db"), WebPushRegisterUnavailable},
		{"wrapped 422", fmt.Errorf("create: %w", ne(422, "x")), WebPushRegisterDisabled},
		{"nil", nil, WebPushRegisterUnavailable},
	}
	for _, tc := range cases {
		if got := ClassifyWebPushRegister(tc.err); got != tc.want {
			t.Errorf("%s: got %s, want %s", tc.name, got, tc.want)
		}
	}
}

func TestWebPushRegisterFailureString(t *testing.T) {
	for f, want := range map[WebPushRegisterFailure]string{
		WebPushRegisterUnavailable:     "unavailable",
		WebPushRegisterDisabled:        "disabled",
		WebPushRegisterInvalidEndpoint: "invalid_endpoint",
		WebPushRegisterLimit:           "limit",
		WebPushRegisterFailure(99):     "unavailable",
		WebPushRegisterFailure(-1):     "unavailable",
	} {
		if got := f.String(); got != want {
			t.Errorf("%d: got %q, want %q", int(f), got, want)
		}
	}
	var zero WebPushRegisterFailure
	if zero != WebPushRegisterUnavailable {
		t.Fatal("zero value must be Unavailable")
	}
}
