package app

import (
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"testing"
	"time"
)

func TestTargetHostFromEnv(t *testing.T) {
	label63 := strings.Repeat("a", 63)
	label64 := strings.Repeat("a", 64)
	cases := []struct {
		name string
		env  map[string]string
		want string
	}{
		{"birthdays moves to dates", map[string]string{"APP_HOSTNAME": "birthdays", "PLATFORM_DOMAIN": "example.test"}, "dates.example.test"},
		{"already dates", map[string]string{"APP_HOSTNAME": "dates", "PLATFORM_DOMAIN": "example.test"}, ""},
		{"nothing set", nil, ""},
		{"APP_HOSTNAME unset", map[string]string{"PLATFORM_DOMAIN": "example.test"}, ""},
		{"APP_HOSTNAME empty", map[string]string{"APP_HOSTNAME": "", "PLATFORM_DOMAIN": "example.test"}, ""},
		{"PLATFORM_DOMAIN unset", map[string]string{"APP_HOSTNAME": "birthdays"}, ""},
		{"PLATFORM_DOMAIN empty", map[string]string{"APP_HOSTNAME": "birthdays", "PLATFORM_DOMAIN": ""}, ""},
		{"domain with port", map[string]string{"APP_HOSTNAME": "birthdays", "PLATFORM_DOMAIN": "example.test:8443"}, ""},
		{"domain with path", map[string]string{"APP_HOSTNAME": "birthdays", "PLATFORM_DOMAIN": "example.test/x"}, ""},
		{"domain with scheme", map[string]string{"APP_HOSTNAME": "birthdays", "PLATFORM_DOMAIN": "https://example.test"}, ""},
		{"domain upper case", map[string]string{"APP_HOSTNAME": "birthdays", "PLATFORM_DOMAIN": "Example.test"}, ""},
		{"domain single label", map[string]string{"APP_HOSTNAME": "birthdays", "PLATFORM_DOMAIN": "example"}, ""},
		{"domain trailing dot", map[string]string{"APP_HOSTNAME": "birthdays", "PLATFORM_DOMAIN": "example.test."}, ""},
		{"domain leading dot", map[string]string{"APP_HOSTNAME": "birthdays", "PLATFORM_DOMAIN": ".example.test"}, ""},
		{"domain label of 63", map[string]string{"APP_HOSTNAME": "birthdays", "PLATFORM_DOMAIN": label63 + ".test"}, "dates." + label63 + ".test"},
		{"domain label over 63", map[string]string{"APP_HOSTNAME": "birthdays", "PLATFORM_DOMAIN": label64 + ".test"}, ""},
		{"domain over 253", map[string]string{"APP_HOSTNAME": "birthdays", "PLATFORM_DOMAIN": strings.Repeat(label63+".", 4) + "test"}, ""},
		{"app upper case", map[string]string{"APP_HOSTNAME": "Birthdays", "PLATFORM_DOMAIN": "example.test"}, ""},
		{"app with dot", map[string]string{"APP_HOSTNAME": "a.b", "PLATFORM_DOMAIN": "example.test"}, ""},
		{"app with port", map[string]string{"APP_HOSTNAME": "birthdays:8443", "PLATFORM_DOMAIN": "example.test"}, ""},
		{"app too short", map[string]string{"APP_HOSTNAME": "a", "PLATFORM_DOMAIN": "example.test"}, ""},
		{"app starts with digit", map[string]string{"APP_HOSTNAME": "1birthdays", "PLATFORM_DOMAIN": "example.test"}, ""},
		{"app over 31 chars", map[string]string{"APP_HOSTNAME": "a" + strings.Repeat("b", 31), "PLATFORM_DOMAIN": "example.test"}, ""},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := targetHostFromEnv(func(k string) string { return c.env[k] }); got != c.want {
				t.Fatalf("targetHostFromEnv = %q, want %q", got, c.want)
			}
		})
	}
}

// target_host comes from config, so the request Host never changes it.
func TestMeTargetHostIgnoresTheRequestHost(t *testing.T) {
	for _, c := range []struct {
		name string
		env  map[string]string
		want string
	}{
		{"birthdays", map[string]string{"APP_HOSTNAME": "birthdays", "PLATFORM_DOMAIN": "example.test"}, "dates.example.test"},
		{"dates", map[string]string{"APP_HOSTNAME": "dates", "PLATFORM_DOMAIN": "example.test"}, ""},
		{"unset", nil, ""},
	} {
		t.Run(c.name, func(t *testing.T) {
			th := targetHostFromEnv(func(k string) string { return c.env[k] })
			hn := newHarnessWith(t, func(s *Server) { s.TargetHost = th })
			for _, host := range []string{testHost, "dates.example.test", "other.example.test"} {
				rec := hn.do(req{method: "GET", path: "/api/me", host: host})
				if rec.Code != 200 {
					t.Fatalf("host %s: status %d", host, rec.Code)
				}
				var out map[string]any
				if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
					t.Fatal(err)
				}
				got, ok := out["target_host"].(string)
				if !ok || got != c.want {
					t.Fatalf("host %s: target_host = %v, want %q", host, out["target_host"], c.want)
				}
				if _, ok := out["settings"]; !ok {
					t.Fatalf("host %s: settings missing", host)
				}
			}
		})
	}
}

func TestProductionDepsReadsTheTargetHost(t *testing.T) {
	t.Setenv("APP_HOSTNAME", "birthdays")
	t.Setenv("PLATFORM_DOMAIN", "example.test")
	d, err := ProductionDeps("test", slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatal(err)
	}
	if d.TargetHost != "dates.example.test" {
		t.Fatalf("Deps.TargetHost = %q, want dates.example.test", d.TargetHost)
	}
	t.Setenv("APP_HOSTNAME", "dates")
	d, err = ProductionDeps("test", slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		t.Fatal(err)
	}
	if d.TargetHost != "" {
		t.Fatalf("Deps.TargetHost = %q, want empty", d.TargetHost)
	}
}

func TestRunWiresAndLogsTheTargetHost(t *testing.T) {
	d, _ := fakeDeps(t, &fakeBackend{fakeStore: newFakeStore()}, true)
	logs := &syncBuffer{}
	d.Logger = slog.New(slog.NewTextHandler(logs, nil))
	d.TargetHost = "dates.example.test"
	startRun(t, d, func(base string) {
		resp, err := doAs(base+"/api/me", alice)
		if err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(resp, `"target_host":"dates.example.test"`) {
			t.Fatalf("/api/me = %s, want target_host from Deps", resp)
		}
	})
	if !strings.Contains(logs.String(), "target_host=dates.example.test") {
		t.Fatalf("log lacks target_host:\n%s", logs.String())
	}
}

// doAs does an authenticated GET against a running server and returns the body.
func doAs(url, email string) (string, error) {
	r, err := http.NewRequest("GET", url, nil)
	if err != nil {
		return "", err
	}
	r.Header.Set("X-Test-Email", email)
	resp, err := (&http.Client{Timeout: 10 * time.Second}).Do(r)
	if err != nil {
		return "", err
	}
	defer func() { _ = resp.Body.Close() }()
	b, err := io.ReadAll(resp.Body)
	return string(b), err
}
