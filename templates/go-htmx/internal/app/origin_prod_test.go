//go:build !dev

package app

import (
	"net/http/httptest"
	"testing"
)

// The route-level pin: through the guarded POST /notes, a dev-only Origin is refused by the production build and
// creates nothing, so a dev allowance leaking into prod fails here.
func TestProductionBuildGuardRefusesDevOriginsOnTheRoute(t *testing.T) {
	for _, origin := range []string{"http://" + testHost, "http://localhost:5173"} {
		hn := newHarness(t)
		rec := hn.do(formPost("text=hi", map[string]string{"Content-Type": formType, "Origin": origin}))
		if rec.Code != 403 || hn.store.count() != 0 {
			t.Errorf("origin %q = %d with %d notes, want 403 and none", origin, rec.Code, hn.store.count())
		}
	}
	hn := newHarness(t)
	if rec := hn.do(formPost("text=hi", map[string]string{"Content-Type": formType, "Origin": "https://" + testHost})); rec.Code != 303 {
		t.Errorf("the app's own https origin = %d, want 303", rec.Code)
	}
}

// The origin rules are also pinned on crossSite itself.
func TestProductionBuildRefusesDevOrigins(t *testing.T) {
	for _, origin := range []string{"http://" + testHost, "http://localhost:5173", "http://localhost:8080", "https://localhost:5173"} {
		r := httptest.NewRequest("POST", "/", nil)
		r.Host = testHost
		r.Header.Set("Origin", origin)
		if !crossSite(r) {
			t.Errorf("origin %q is accepted by the production build, want it refused", origin)
		}
	}
	r := httptest.NewRequest("POST", "/", nil)
	r.Host = testHost
	r.Header.Set("Origin", "https://"+testHost)
	if crossSite(r) {
		t.Error("the app's own https origin is refused")
	}
}
