//go:build dev

package app

import (
	"net/http/httptest"
	"testing"
)

func crossSiteWithOrigin(origin string) bool {
	r := httptest.NewRequest("POST", "/", nil)
	r.Host = testHost
	r.Header.Set("Origin", origin)
	return crossSite(r)
}

// The route-level pin: through the guarded POST /notes the dev-only Origins pass and foreign ones are refused.
func TestDevBuildGuardAcceptsDevOriginsOnTheRoute(t *testing.T) {
	for _, origin := range []string{"http://" + testHost, "http://localhost:5173"} {
		hn := newHarness(t)
		rec := hn.do(formPost("text=hi", map[string]string{"Content-Type": formType, "Origin": origin}))
		if rec.Code != 303 || hn.store.count() != 1 {
			t.Errorf("origin %q = %d with %d notes, want 303 and one", origin, rec.Code, hn.store.count())
		}
	}
	for _, origin := range []string{"https://evil.example", "http://localhost:5174", "null"} {
		hn := newHarness(t)
		rec := hn.do(formPost("text=hi", map[string]string{"Content-Type": formType, "Origin": origin}))
		if rec.Code != 403 || hn.store.count() != 0 {
			t.Errorf("origin %q = %d with %d notes, want 403 and none", origin, rec.Code, hn.store.count())
		}
	}
}

// The origin rules are also pinned on crossSite itself.
func TestDevBuildAcceptsPlainHTTPAndLocalDevOrigins(t *testing.T) {
	for _, origin := range []string{"http://" + testHost, "http://localhost:5173", "https://" + testHost} {
		if crossSiteWithOrigin(origin) {
			t.Errorf("origin %q is refused by the dev build, want it accepted", origin)
		}
	}
}

func TestDevBuildStillRefusesForeignOrigins(t *testing.T) {
	for _, origin := range []string{"https://evil.example", "http://evil.example", "http://localhost:5174", "http://localhost", "https://localhost:5173", "null"} {
		if !crossSiteWithOrigin(origin) {
			t.Errorf("origin %q is accepted by the dev build, want it refused", origin)
		}
	}
}
