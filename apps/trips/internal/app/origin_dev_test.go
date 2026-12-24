//go:build dev

package app

import "testing"

func TestDevBuildAcceptsPlainHTTPAndViteOrigins(t *testing.T) {
	for _, origin := range []string{"http://" + testHost, "http://localhost:5173", "https://" + testHost} {
		hn := newHarnessWith(t, notifsOn)
		rec := hn.do(req{method: "POST", path: guardPath, json: true, body: `{}`, header: map[string]string{"Origin": origin}})
		if rec.Code != 409 {
			t.Errorf("origin %q = %d, want 409 (past the guards)", origin, rec.Code)
		}
	}
}

func TestDevBuildStillRefusesForeignOrigins(t *testing.T) {
	for _, origin := range []string{"https://evil.example", "http://evil.example", "http://localhost:5174", "http://localhost", "https://localhost:5173", "null"} {
		hn := newHarnessWith(t, notifsOn)
		rec := hn.do(req{method: "POST", path: guardPath, json: true, body: `{}`, header: map[string]string{"Origin": origin}})
		if rec.Code != 403 {
			t.Errorf("origin %q = %d, want 403", origin, rec.Code)
		}
		if len(hn.store.ntfyUsers) != 0 {
			t.Errorf("origin %q had an effect", origin)
		}
	}
}
