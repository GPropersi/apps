package cftest

import (
	"io"
	"net/http"
	"strings"
	"testing"
)

const (
	tTok  = "tok-cftest"
	tAcct = "0123456789abcdef0123456789abcdef"
	tG1   = "11111111-1111-1111-1111-111111111111"
	tG2   = "22222222-2222-2222-2222-222222222222"
	tBody = `{"name":"n","include":[],"exclude":[],"require":[]}`
)

func call(t *testing.T, f *Fake, method, group, body string) (int, string) {
	t.Helper()
	req, err := http.NewRequest(method, f.URL()+"/accounts/"+tAcct+"/access/groups/"+group, strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+tTok)
	r, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer r.Body.Close()
	b, _ := io.ReadAll(r.Body)
	return r.StatusCode, string(b)
}

func TestSingleGroupBehaviourUnchanged(t *testing.T) {
	f := New(t, tTok, tAcct, tG1, tBody)
	if s, _ := call(t, f, http.MethodGet, tG1, ""); s != 200 {
		t.Fatalf("primary GET: %d", s)
	}
	if s, _ := call(t, f, http.MethodGet, tG2, ""); s != 404 {
		t.Fatalf("unknown group GET: %d", s)
	}
	if f.StoredFor(tG2) != nil {
		t.Fatal("StoredFor of an unknown group must be nil")
	}
}

func TestTwoGroupsAreIndependent(t *testing.T) {
	f := New(t, tTok, tAcct, tG1, `{"name":"one","include":[],"exclude":[],"require":[]}`)
	f.SetStoredFor(tG2, `{"name":"two","include":[],"exclude":[],"require":[]}`)

	for g, name := range map[string]string{tG1: `"name":"one"`, tG2: `"name":"two"`} {
		s, b := call(t, f, http.MethodGet, g, "")
		if s != 200 || !strings.Contains(b, name) || !strings.Contains(b, `"id":"`+g+`"`) {
			t.Fatalf("GET %s: %d %s", g, s, b)
		}
	}

	put := `{"name":"two-edited","include":[{"email":{"email":"a@example.test"}}],"exclude":[],"require":[]}`
	if s, b := call(t, f, http.MethodPut, tG2, put); s != 200 {
		t.Fatalf("PUT second group: %d %s", s, b)
	}
	if got := string(f.StoredFor(tG2)["name"]); got != `"two-edited"` {
		t.Fatalf("second group name = %s", got)
	}
	if got := string(f.Stored()["name"]); got != `"one"` {
		t.Fatalf("primary group changed by a PUT to the second: %s", got)
	}

	f.SetStoredFor(tG1, `{"name":"one-b","include":[],"exclude":[],"require":[]}`)
	if got := string(f.StoredFor(tG2)["name"]); got != `"two-edited"` {
		t.Fatalf("SetStoredFor on one group touched the other: %s", got)
	}
	if got := string(f.Stored()["name"]); got != `"one-b"` {
		t.Fatalf("SetStored/Stored mismatch: %s", got)
	}
}

func TestRequestsRecordThePath(t *testing.T) {
	f := New(t, tTok, tAcct, tG1, tBody)
	f.SetStoredFor(tG2, tBody)
	call(t, f, http.MethodGet, tG1, "")
	call(t, f, http.MethodGet, tG2, "")
	reqs := f.Requests()
	if len(reqs) != 2 || !strings.HasSuffix(reqs[0].Path, "/"+tG1) || !strings.HasSuffix(reqs[1].Path, "/"+tG2) {
		t.Fatalf("requests: %+v", reqs)
	}
}
