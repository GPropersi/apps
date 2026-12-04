package cfgroup

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/gpropersi/apps/platform/access/internal/cftest"
)

const (
	sentinel = "SENTINEL-TOKEN-NOT-REAL"
	acct     = "00000000000000000000000000000000"
	gid      = "00000000-0000-0000-0000-000000000000"
)

const richGroup = `{"created_at":"2020-01-01T00:00:00Z","updated_at":"2020-01-02T00:00:00Z","name":"platform users","is_default":false,` +
	`"include":[{"email":{"email":"Alice@Example.test"}},{"email_domain":{"domain":"example.test"}},{"everyone":{}},` +
	`{"group":{"id":"g1"}},{"future_rule":{"x":[1,2,{"b":1,"a":2}]}},{"email":{"email":"bob@example.test"}}],` +
	`"exclude":[{"email":{"email":"x@example.test"}}],"require":[{"future":{"k":"v"}}]}`

func newFake(t *testing.T, result string) (*cftest.Fake, *Client, *logSink) {
	t.Helper()
	f := cftest.New(t, sentinel, acct, gid, result)
	ls := &logSink{}
	return f, NewClient(sentinel, WithBaseURL(f.URL()), WithLog(ls.add)), ls
}

type logSink struct {
	mu    sync.Mutex
	lines []string
}

func (l *logSink) add(s string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.lines = append(l.lines, s)
}

func (l *logSink) all() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return strings.Join(l.lines, "\n")
}

func canonEq(t *testing.T, a, b json.RawMessage) bool {
	t.Helper()
	ca, ok1 := canonical(a)
	cb, ok2 := canonical(b)
	return ok1 && ok2 && ca == cb
}

func TestGetPutHappyPathPreservesRules(t *testing.T) {
	f, c, ls := newFake(t, richGroup)
	g, err := c.Get(context.Background(), acct, gid)
	if err != nil {
		t.Fatal(err)
	}
	if g.ID != gid || g.Name != "platform users" || len(g.Include) != 6 {
		t.Fatalf("unexpected group: %+v", g)
	}
	if g.IsDefault == nil || *g.IsDefault {
		t.Fatal("is_default must be present and false")
	}
	if _, ok := g.extra["created_at"]; !ok {
		t.Fatal("unknown top-level field must be kept")
	}
	g2, changed := WithEmail(g, "  New@Example.TEST ")
	if !changed {
		t.Fatal("expected change")
	}
	out, err := c.Put(context.Background(), acct, gid, g2)
	if err != nil {
		t.Fatal(err)
	}
	if !SameExceptEmails(g, out) {
		t.Fatal("non-email rules changed through PUT")
	}
	if !slices.Equal(Emails(out), []string{"alice@example.test", "bob@example.test", "new@example.test"}) {
		t.Fatalf("emails: %v", Emails(out))
	}
	stored := f.Stored()
	var inc []json.RawMessage
	if err := json.Unmarshal(stored["include"], &inc); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 6; i++ {
		if !canonEq(t, inc[i], g.Include[i]) {
			t.Fatalf("include rule %d reordered or changed", i)
		}
	}
	if !strings.Contains(ls.all(), "cloudflare GET: start") || !strings.Contains(ls.all(), "cloudflare PUT: end status=200") {
		t.Fatalf("log lines missing: %q", ls.all())
	}
}

func TestEveryRequestCarriesBearerAndPutBodyShape(t *testing.T) {
	f, c, _ := newFake(t, `{"name":"n","include":[]}`)
	g, err := c.Get(context.Background(), acct, gid)
	if err != nil {
		t.Fatal(err)
	}
	if g.IsDefault != nil {
		t.Fatal("is_default absent on GET must stay nil")
	}
	if _, err := c.Put(context.Background(), acct, gid, g); err != nil {
		t.Fatal(err)
	}
	reqs := f.Requests()
	if len(reqs) != 2 {
		t.Fatalf("requests: %d", len(reqs))
	}
	for _, r := range reqs {
		if r.AuthHeader != "Bearer "+sentinel {
			t.Fatalf("bad auth header on %s", r.Method)
		}
	}
	var body map[string]json.RawMessage
	if err := json.Unmarshal([]byte(reqs[1].Body), &body); err != nil {
		t.Fatal(err)
	}
	for _, k := range []string{"id", "created_at", "updated_at", "is_default"} {
		if _, ok := body[k]; ok {
			t.Fatalf("PUT body must not carry %s", k)
		}
	}
	for _, k := range []string{"include", "exclude", "require"} {
		if string(body[k]) != "[]" {
			t.Fatalf("%s must be [] not %s", k, body[k])
		}
	}
}

func TestPutIncludesIsDefaultOnlyWhenPresent(t *testing.T) {
	f, c, _ := newFake(t, `{"name":"n","is_default":true,"include":[]}`)
	g, err := c.Get(context.Background(), acct, gid)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := c.Put(context.Background(), acct, gid, g); err != nil {
		t.Fatal(err)
	}
	reqs := f.Requests()
	if !strings.Contains(reqs[1].Body, `"is_default":true`) {
		t.Fatalf("is_default missing: %s", reqs[1].Body)
	}
}

func TestHTTPStatusesMapToAPIError(t *testing.T) {
	for _, st := range []int{400, 401, 403, 404, 429, 500} {
		t.Run(fmt.Sprint(st), func(t *testing.T) {
			f, c, _ := newFake(t, `{"name":"n","include":[]}`)
			f.SetIntercept(func(cftest.Request) *cftest.Reply {
				return &cftest.Reply{Status: st, Body: `{"success":false,"errors":[{"code":1234,"message":"boom"}]}`}
			})
			_, err := c.Get(context.Background(), acct, gid)
			var ae *APIError
			if !errors.As(err, &ae) || ae.Status != st || len(ae.Codes) != 1 || ae.Codes[0] != 1234 || ae.Messages[0] != "boom" {
				t.Fatalf("want APIError %d, got %v", st, err)
			}
			var pe *APIError
			if _, err := c.Put(context.Background(), acct, gid, Group{Name: "n"}); !errors.As(err, &pe) || pe.Status != st {
				t.Fatalf("PUT: want APIError %d, got %v", st, err)
			}
		})
	}
}

func TestBadBodiesAreErrors(t *testing.T) {
	cases := map[string]struct {
		body string
		want error
	}{
		"non-json":       {"<html>", ErrUnparseable},
		"empty":          {"", ErrUnparseable},
		"no result":      {`{"success":true,"errors":[]}`, ErrUnparseable},
		"null result":    {`{"success":true,"result":null}`, ErrUnparseable},
		"no include":     {`{"success":true,"result":{"id":"` + gid + `","name":"n"}}`, ErrUnparseable},
		"id mismatch":    {`{"success":true,"result":{"id":"other","name":"n","include":[]}}`, ErrIDMismatch},
		"missing id":     {`{"success":true,"result":{"name":"n","include":[]}}`, ErrIDMismatch},
		"success absent": {`{"result":{"id":"` + gid + `","name":"n","include":[]}}`, ErrUnparseable},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			f, c, _ := newFake(t, `{"name":"n","include":[]}`)
			f.SetIntercept(func(cftest.Request) *cftest.Reply { return &cftest.Reply{Status: 200, Body: tc.body} })
			_, err := c.Get(context.Background(), acct, gid)
			if !errors.Is(err, tc.want) {
				t.Fatalf("want %v, got %v", tc.want, err)
			}
		})
	}
}

func TestSuccessFalseWith200IsAPIError(t *testing.T) {
	f, c, _ := newFake(t, `{"name":"n","include":[]}`)
	f.SetIntercept(func(cftest.Request) *cftest.Reply {
		return &cftest.Reply{Status: 200, Body: `{"success":false,"errors":[{"code":9,"message":"nope"}],"result":{"id":"` + gid + `","name":"n","include":[]}}`}
	})
	_, err := c.Get(context.Background(), acct, gid)
	var ae *APIError
	if !errors.As(err, &ae) || ae.Status != 200 {
		t.Fatalf("want APIError, got %v", err)
	}
}

func TestRedirectNotFollowed(t *testing.T) {
	f, c, _ := newFake(t, `{"name":"n","include":[]}`)
	f.SetIntercept(func(r cftest.Request) *cftest.Reply {
		return &cftest.Reply{Status: 302, Body: "", Location: "/elsewhere"}
	})
	_, err := c.Get(context.Background(), acct, gid)
	var ae *APIError
	if !errors.As(err, &ae) || ae.Status != 302 {
		t.Fatalf("want APIError 302, got %v", err)
	}
	if len(f.Requests()) != 1 {
		t.Fatalf("redirect was followed: %d requests", len(f.Requests()))
	}
}

func TestRedirectNotFollowedWithCustomHTTPClient(t *testing.T) {
	f := cftest.New(t, sentinel, acct, gid, `{"name":"n","include":[]}`)
	f.SetIntercept(func(r cftest.Request) *cftest.Reply {
		return &cftest.Reply{Status: 307, Location: "/elsewhere"}
	})
	c := NewClient(sentinel, WithBaseURL(f.URL()), WithHTTPClient(&http.Client{}))
	if _, err := c.Get(context.Background(), acct, gid); err == nil {
		t.Fatal("expected error")
	}
	if len(f.Requests()) != 1 {
		t.Fatal("redirect followed")
	}
}

func TestOversizeBodyRejected(t *testing.T) {
	f, c, _ := newFake(t, `{"name":"n","include":[]}`)
	big := `{"success":true,"result":{"id":"` + gid + `","name":"` + strings.Repeat("a", 1<<20) + `","include":[]}}`
	f.SetIntercept(func(cftest.Request) *cftest.Reply { return &cftest.Reply{Status: 200, Body: big} })
	if _, err := c.Get(context.Background(), acct, gid); !errors.Is(err, ErrUnparseable) {
		t.Fatalf("want ErrUnparseable, got %v", err)
	}
}

func TestTokenNeverAppears(t *testing.T) {
	f, c, ls := newFake(t, `{"name":"n","include":[]}`)
	f.SetIntercept(func(cftest.Request) *cftest.Reply {
		return &cftest.Reply{Status: 403, Body: `{"success":false,"errors":[{"code":1,"message":"bad token ` + sentinel + `"}]}`}
	})
	_, err := c.Get(context.Background(), acct, gid)
	var ae *APIError
	if !errors.As(err, &ae) || strings.Contains(err.Error(), sentinel) || len(ae.Messages) != 1 ||
		strings.Contains(ae.Messages[0], sentinel) || !strings.Contains(ae.Messages[0], redacted) {
		t.Fatalf("API error leaks token or was not redacted: %v", err)
	}
	// A 200 success:false body carrying the token, on PUT.
	f.SetIntercept(func(cftest.Request) *cftest.Reply {
		return &cftest.Reply{Status: 200, Body: `{"success":false,"errors":[{"code":2,"message":"` + sentinel + `"}]}`}
	})
	_, err = c.Put(context.Background(), acct, gid, Group{Name: "n"})
	if err == nil || strings.Contains(err.Error(), sentinel) {
		t.Fatalf("PUT error leaks token: %v", err)
	}
	// Transport failure whose URL itself contains the token: scrub must hide it in the error and the log.
	lower := strings.ToLower(sentinel)
	bad := NewClient(lower, WithBaseURL("http://"+lower+".invalid"), WithLog(ls.add))
	_, err = bad.Get(context.Background(), acct, gid)
	if err == nil || strings.Contains(err.Error(), lower) || !strings.Contains(err.Error(), redacted) || strings.Contains(ls.all(), lower) {
		t.Fatalf("transport error or log leaks token: %v", err)
	}
	f.Server.Close()
	if _, err = c.Get(context.Background(), acct, gid); err == nil || strings.Contains(err.Error(), sentinel) {
		t.Fatalf("transport error leaks token: %v", err)
	}
	if strings.Contains(ls.all(), sentinel) {
		t.Fatal("log leaks token")
	}
	for _, s := range []string{fmt.Sprintf("%v", c), fmt.Sprintf("%+v", c), fmt.Sprintf("%#v", c), fmt.Sprintf("%+v", *c)} {
		if strings.Contains(s, sentinel) {
			t.Fatalf("formatting leaks token: %s", s)
		}
	}
}

func TestEmptyIDsRefused(t *testing.T) {
	_, c, _ := newFake(t, `{"name":"n","include":[]}`)
	if _, err := c.Get(context.Background(), "", gid); err == nil {
		t.Fatal("empty account id must fail")
	}
	if _, err := c.Get(context.Background(), acct, ""); err == nil {
		t.Fatal("empty group id must fail")
	}
	for _, bad := range [][2]string{{"..", gid}, {acct, ".."}, {"ABC", gid}, {acct, "not-a-uuid"}, {acct + "/x", gid}} {
		if _, err := c.Get(context.Background(), bad[0], bad[1]); err == nil {
			t.Fatalf("malformed ids %v must fail", bad)
		}
	}
	for _, tok := range []string{"", "  ", "a b", "a\nb"} {
		tc := NewClient(tok, WithBaseURL("http://127.0.0.1:1"))
		if _, err := tc.Get(context.Background(), acct, gid); err == nil || !strings.Contains(err.Error(), "token") {
			t.Fatalf("token %q must be refused before any request: %v", tok, err)
		}
	}
	if _, err := c.Put(context.Background(), acct, gid, Group{}); err == nil {
		t.Fatal("PUT with an empty name must fail")
	}
}

func TestEmptyNameResultIsError(t *testing.T) {
	f, c, _ := newFake(t, `{"name":"n","include":[]}`)
	f.SetIntercept(func(cftest.Request) *cftest.Reply {
		return &cftest.Reply{Body: `{"success":true,"result":{"id":"` + gid + `","include":[]}}`}
	})
	if _, err := c.Get(context.Background(), acct, gid); !errors.Is(err, ErrUnparseable) {
		t.Fatalf("a nameless group must be unparseable: %v", err)
	}
}

func TestInterceptHookMayCallFakeAndApplyThenFail(t *testing.T) {
	f, c, _ := newFake(t, `{"name":"n","include":[]}`)
	g, err := c.Get(context.Background(), acct, gid)
	if err != nil {
		t.Fatal(err)
	}
	g2, _ := WithEmail(g, "a@b.test")
	f.SetIntercept(func(r cftest.Request) *cftest.Reply {
		_ = f.Requests()
		if r.Method == http.MethodPut {
			return &cftest.Reply{Status: 500, Body: `{"success":false}`, Apply: true}
		}
		return nil
	})
	if _, err := c.Put(context.Background(), acct, gid, g2); err == nil {
		t.Fatal("expected PUT error")
	}
	after, err := c.Get(context.Background(), acct, gid)
	if err != nil || len(Emails(after)) != 1 {
		t.Fatalf("the write should have landed: %v %v", Emails(after), err)
	}
	if r := f.Requests(); r[len(r)-1].MethodSeq != 2 {
		t.Fatalf("MethodSeq: %+v", r[len(r)-1])
	}
}

func TestNormalizeEmail(t *testing.T) {
	good := map[string]string{
		"a@b.test":               "a@b.test",
		"  User@Example.TEST \n": "user@example.test",
		"first.last+tag@b.test":  "first.last+tag@b.test",
	}
	for in, want := range good {
		got, err := NormalizeEmail(in)
		if err != nil || got != want {
			t.Errorf("%q: got %q, %v", in, got, err)
		}
	}
	bad := []string{
		"", "   ", "a@b@c", "x <a@b.test>", "a@b.test,c@d.test", "a@b.test;c@d.test", "a b@c.test", "a@b.test c@d.test",
		"<a@b.test>", `"a"@b.test`, "noat", "@b.test", "a@", "a\x00@b.test",
		strings.Repeat("a", 65) + "@b.test",
		strings.Repeat("a", 64) + "@" + strings.Repeat("b", 63) + "." + strings.Repeat("c", 63) + "." + strings.Repeat("d", 58) + ".com", // 255
		"a@b", "a@localhost", "a@[1.2.3" + ".4]", "a@.b.test", "a@b.test.", "a@b..test", "*@x.test",
	}
	for _, in := range bad {
		if got, err := NormalizeEmail(in); err == nil || !errors.Is(err, ErrInvalidEmail) {
			t.Errorf("%q should be rejected, got %q %v", in, got, err)
		}
	}
	if _, err := NormalizeEmail(strings.Repeat("a", 64) + "@b.test"); err != nil {
		t.Errorf("64-char local part is valid: %v", err)
	}
	max254 := strings.Repeat("a", 64) + "@" + strings.Repeat("b", 63) + "." + strings.Repeat("c", 63) + "." + strings.Repeat("d", 57) + ".com"
	if len(max254) != 254 {
		t.Fatalf("fixture length %d", len(max254))
	}
	if _, err := NormalizeEmail(max254); err != nil {
		t.Errorf("254-char address is valid: %v", err)
	}
}

func raws(s ...string) []json.RawMessage {
	out := make([]json.RawMessage, len(s))
	for i, v := range s {
		out[i] = json.RawMessage(v)
	}
	return out
}

func TestIsEmailRule(t *testing.T) {
	yes := `{"email":{"email":"a@b.test"}}`
	if e, ok := IsEmailRule(json.RawMessage(yes)); !ok || e != "a@b.test" {
		t.Fatal("plain email rule not recognized")
	}
	for _, no := range []string{
		`{"email":{"email":"a@b.test","extra":1}}`, `{"email":{}}`, `{"email":{"email":5}}`, `{"email":"a@b.test"}`,
		`{"email":{"email":"a@b.test"},"other":{}}`, `{"email_domain":{"domain":"b.test"}}`, `[]`, `"x"`, `{}`, `null`,
	} {
		if _, ok := IsEmailRule(json.RawMessage(no)); ok {
			t.Errorf("%s must be opaque", no)
		}
	}
}

func TestWithAndWithoutEmail(t *testing.T) {
	g := Group{Name: "n", Include: raws(
		`{"email":{"email":"Alice@Example.test"}}`, `{"everyone":{}}`, `{"email":{"email":"alice@example.test"}}`,
		`{"email":{"email":"Bob@Example.test"}}`)}
	if _, changed := WithEmail(g, "ALICE@example.test"); changed {
		t.Fatal("duplicate add must be a no-op")
	}
	if _, changed := WithEmail(g, "bad"); changed {
		t.Fatal("invalid add must not change")
	}
	added, changed := WithEmail(g, "c@example.test")
	if !changed || len(added.Include) != 5 || len(g.Include) != 4 {
		t.Fatal("add must append without aliasing the input")
	}
	if string(added.Include[4]) != `{"email":{"email":"c@example.test"}}` {
		t.Fatalf("appended rule: %s", added.Include[4])
	}
	removed, changed := WithoutEmail(g, " alice@EXAMPLE.test")
	if !changed || len(removed.Include) != 2 {
		t.Fatalf("rm must drop every match: %v", removed.Include)
	}
	if string(removed.Include[0]) != `{"everyone":{}}` || string(removed.Include[1]) != `{"email":{"email":"Bob@Example.test"}}` {
		t.Fatal("rm must keep other rules in order and original case")
	}
	if _, changed := WithoutEmail(g, "nobody@example.test"); changed {
		t.Fatal("rm of a non-member must be a no-op")
	}
	if len(g.Include) != 4 {
		t.Fatal("input mutated")
	}
}

func TestEmailsSortedUnique(t *testing.T) {
	g := Group{Include: raws(`{"email":{"email":"B@x.test"}}`, `{"everyone":{}}`, `{"email":{"email":"a@x.test"}}`, `{"email":{"email":"b@X.test"}}`)}
	if got := Emails(g); !slices.Equal(got, []string{"a@x.test", "b@x.test"}) {
		t.Fatalf("emails: %v", got)
	}
	if got := Emails(Group{}); got == nil || len(got) != 0 {
		t.Fatal("empty group must give an empty non-nil slice")
	}
}

func TestWarnings(t *testing.T) {
	g := Group{Include: raws(`{"email":{"email":"a@b.test"}}`, `{"email_domain":{"domain":"b.test"}}`, `{"everyone":{}}`),
		Exclude: raws(`{"everyone":{}}`), Require: raws(`{"x":{}}`, `{"y":{}}`)}
	w := strings.Join(Warnings(g), "|")
	for _, want := range []string{"email_domain", "everyone", "1 exclude", "2 require"} {
		if !strings.Contains(w, want) {
			t.Errorf("warnings %q missing %q", w, want)
		}
	}
	if len(Warnings(Group{Include: raws(`{"email":{"email":"a@b.test"}}`)})) != 0 {
		t.Fatal("email-only group has no warnings")
	}
}

func TestSameExceptEmails(t *testing.T) {
	base := Group{Name: "n", Include: raws(`{"email":{"email":"a@b.test"}}`, `{"x":{"b":1,"a":2}}`),
		Exclude: raws(`{"e":{}}`), Require: raws()}
	other := Group{Name: "n", Include: raws(`{"x":{"a":2,"b":1}}`, `{"email":{"email":"z@b.test"}}`),
		Exclude: raws(`{"e":{}}`), Require: nil}
	if !SameExceptEmails(base, other) {
		t.Fatal("key order and email differences must not matter")
	}
	cases := map[string]Group{
		"name":    {Name: "m", Include: other.Include, Exclude: other.Exclude},
		"exclude": {Name: "n", Include: other.Include, Exclude: raws()},
		"require": {Name: "n", Include: other.Include, Exclude: other.Exclude, Require: raws(`{"r":{}}`)},
		"include": {Name: "n", Include: raws(`{"x":{"a":3,"b":1}}`), Exclude: other.Exclude},
		"order":   {Name: "n", Include: raws(`{"y":{}}`, `{"x":{"a":2,"b":1}}`), Exclude: other.Exclude},
	}
	for name, g := range cases {
		if SameExceptEmails(base, g) {
			t.Errorf("%s difference must be detected", name)
		}
	}
	two := Group{Name: "n", Include: raws(`{"y":{}}`, `{"x":{"a":2,"b":1}}`), Exclude: raws(`{"e":{}}`)}
	three := Group{Name: "n", Include: raws(`{"x":{"a":2,"b":1}}`, `{"y":{}}`), Exclude: raws(`{"e":{}}`)}
	if SameExceptEmails(two, three) {
		t.Fatal("non-email rule order matters")
	}
}
