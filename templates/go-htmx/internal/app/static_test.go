package app

import (
	"crypto/sha256"
	"encoding/hex"
	"io/fs"
	"strings"
	"testing"
)

func TestStaticServesWithETagAndAnswers304(t *testing.T) {
	hn := newHarnessWith(t, realStatic(t))
	for _, name := range []string{"htmx.min.js", "app.js", "app.css", "favicon.svg"} {
		rec := hn.do(req{method: "GET", path: "/static/" + name})
		if rec.Code != 200 {
			t.Fatalf("%s = %d, want 200", name, rec.Code)
		}
		if got := rec.Header().Get("Cache-Control"); got != "no-cache" {
			t.Errorf("%s: Cache-Control %q, want no-cache", name, got)
		}
		etag := rec.Header().Get("ETag")
		if len(etag) < 4 || !strings.HasPrefix(etag, `"`) || strings.HasPrefix(etag, "W/") {
			t.Fatalf("%s: ETag %q is not a strong tag", name, etag)
		}
		again := hn.do(req{method: "GET", path: "/static/" + name, header: map[string]string{"If-None-Match": etag}})
		if again.Code != 304 || again.Body.Len() != 0 {
			t.Errorf("%s with a matching If-None-Match = %d (%d body bytes), want an empty 304", name, again.Code, again.Body.Len())
		}
		if again.Header().Get("ETag") != etag {
			t.Errorf("%s: 304 ETag %q, want %q", name, again.Header().Get("ETag"), etag)
		}
		other := hn.do(req{method: "GET", path: "/static/" + name, header: map[string]string{"If-None-Match": `"other"`}})
		if other.Code != 200 {
			t.Errorf("%s with a stale If-None-Match = %d, want 200", name, other.Code)
		}
	}
}

func TestStaticHeadAndUnknownNames(t *testing.T) {
	hn := newHarnessWith(t, realStatic(t))
	if rec := hn.do(req{method: "HEAD", path: "/static/app.css"}); rec.Code != 200 {
		t.Fatalf("HEAD static = %d", rec.Code)
	}
	for _, path := range []string{"/static/nope.js", "/static/", "/static", "/static/a/b.js", "/static/../app.js", "/static/%2e%2e/x"} {
		rec := hn.do(req{method: "GET", path: path})
		if rec.Code != 404 {
			t.Errorf("GET %s = %d, want 404", path, rec.Code)
			continue
		}
		if rec.Header().Get("X-App-Fragment") != "" || rec.Header().Get("HX-Retarget") != "" {
			t.Errorf("GET %s: a static 404 must carry no fragment headers", path)
		}
		if !strings.HasPrefix(rec.Header().Get("Content-Type"), "text/plain") {
			t.Errorf("GET %s: Content-Type %q, want text/plain", path, rec.Header().Get("Content-Type"))
		}
	}
}

func TestStaticDirectoryIs404(t *testing.T) {
	hn := newHarness(t) // the fake file system has an assets/ directory
	if rec := hn.do(req{method: "GET", path: "/static/assets"}); rec.Code != 404 {
		t.Fatalf("a directory = %d, want 404", rec.Code)
	}
}

func TestVendoredHtmxMatchesVERSIONS(t *testing.T) {
	files, err := Static()
	if err != nil {
		t.Fatal(err)
	}
	versions, err := fs.ReadFile(files, "VERSIONS")
	if err != nil {
		t.Fatal(err)
	}
	js, err := fs.ReadFile(files, "htmx.min.js")
	if err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(js)
	want := hex.EncodeToString(sum[:])
	var found bool
	for _, line := range strings.Split(strings.TrimSpace(string(versions)), "\n") {
		f := strings.Fields(line)
		if len(f) == 4 && f[0] == "htmx" && f[2] == "sha256" {
			found = true
			if f[3] != want {
				t.Fatalf("htmx.min.js sha256 is %s but VERSIONS says %s: re-download the exact release and update VERSIONS", want, f[3])
			}
			if !strings.Contains(string(js), `version:"`+f[1]+`"`) {
				t.Fatalf("htmx.min.js does not report version %s", f[1])
			}
		}
	}
	if !found {
		t.Fatal("VERSIONS has no `htmx <version> sha256 <hex>` line")
	}
}

func TestAppJSIsServedNoCache(t *testing.T) {
	rec := newHarnessWith(t, realStatic(t)).do(req{method: "GET", path: "/static/app.js"})
	if rec.Code != 200 || rec.Header().Get("Cache-Control") != "no-cache" {
		t.Fatalf("app.js = %d, Cache-Control %q", rec.Code, rec.Header().Get("Cache-Control"))
	}
}
