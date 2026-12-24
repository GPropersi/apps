//go:build !dev

package app

import "testing"

func TestProductionBuildRefusesDevOrigins(t *testing.T) {
	for _, origin := range []string{"http://" + testHost, "http://localhost:5173", "http://localhost:8080", "https://localhost:5173"} {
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
