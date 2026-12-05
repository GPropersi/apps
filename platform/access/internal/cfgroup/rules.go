package cfgroup

import (
	"bytes"
	"encoding/json"
	"fmt"
	"sort"
	"strings"
)

// IsEmailRule reports whether raw is exactly {"email":{"email":"<string>"}}. Anything else is opaque. The returned
// address is as stored (not normalized).
func IsEmailRule(raw json.RawMessage) (string, bool) {
	var outer map[string]json.RawMessage
	if err := json.Unmarshal(raw, &outer); err != nil || len(outer) != 1 {
		return "", false
	}
	inner, ok := outer["email"]
	if !ok {
		return "", false
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(inner, &fields); err != nil || len(fields) != 1 {
		return "", false
	}
	v, ok := fields["email"]
	if !ok {
		return "", false
	}
	var email string
	if err := json.Unmarshal(v, &email); err != nil {
		return "", false
	}
	return email, true
}

// matchKey is the form membership compares: normalized when valid, else trimmed and lowercased.
func matchKey(stored string) string {
	if n, err := NormalizeEmail(stored); err == nil {
		return n
	}
	return strings.ToLower(strings.TrimSpace(stored))
}

// Emails returns the normalized, sorted, unique email include rules.
func Emails(g Group) []string {
	seen := map[string]bool{}
	out := []string{}
	for _, raw := range g.Include {
		if e, ok := IsEmailRule(raw); ok {
			k := matchKey(e)
			if !seen[k] {
				seen[k] = true
				out = append(out, k)
			}
		}
	}
	sort.Strings(out)
	return out
}

// WithEmail returns g with an email rule appended for email (normalized). changed is false when the address is invalid
// or already a member. Other rules and their order are untouched; the input is never aliased.
func WithEmail(g Group, email string) (Group, bool) {
	n, err := NormalizeEmail(email)
	if err != nil {
		return g, false
	}
	for _, raw := range g.Include {
		if e, ok := IsEmailRule(raw); ok && matchKey(e) == n {
			return g, false
		}
	}
	rule, err := json.Marshal(map[string]map[string]string{"email": {"email": n}})
	if err != nil {
		return g, false
	}
	out := g
	out.Include = append(nonNil(g.Include), rule)
	return out, true
}

// WithoutEmail returns g without every email include rule matching email. Other rules and their order are untouched.
func WithoutEmail(g Group, email string) (Group, bool) {
	n, err := NormalizeEmail(email)
	if err != nil {
		return g, false
	}
	kept := make([]json.RawMessage, 0, len(g.Include))
	for _, raw := range g.Include {
		if e, ok := IsEmailRule(raw); ok && matchKey(e) == n {
			continue
		}
		kept = append(kept, raw)
	}
	if len(kept) == len(g.Include) {
		return g, false
	}
	out := g
	out.Include = kept
	return out, true
}

func ruleTypes(raw json.RawMessage) string {
	var m map[string]json.RawMessage
	if err := json.Unmarshal(raw, &m); err != nil || len(m) == 0 {
		return "unknown"
	}
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return strings.Join(keys, "+")
}

// Warnings lists what a human should know: non-email include rules (types named) and non-empty exclude/require.
func Warnings(g Group) []string {
	var out []string
	for _, raw := range g.Include {
		if _, ok := IsEmailRule(raw); !ok {
			out = append(out, fmt.Sprintf("include has a non-email rule (%s) that is kept as is", ruleTypes(raw)))
		}
	}
	if len(g.Exclude) > 0 {
		out = append(out, fmt.Sprintf("group has %d exclude rule(s) that are kept as is", len(g.Exclude)))
	}
	if len(g.Require) > 0 {
		out = append(out, fmt.Sprintf("group has %d require rule(s) that are kept as is", len(g.Require)))
	}
	return out
}

// canonical re-encodes raw JSON with sorted object keys and exact numbers.
func canonical(raw json.RawMessage) (string, bool) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var v any
	if err := dec.Decode(&v); err != nil {
		return "", false
	}
	out, err := json.Marshal(v)
	if err != nil {
		return "", false
	}
	return string(out), true
}

func sameRules(a, b []json.RawMessage) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		ca, okA := canonical(a[i])
		cb, okB := canonical(b[i])
		if !okA || !okB || ca != cb {
			return false
		}
	}
	return true
}

func nonEmailRules(rules []json.RawMessage) []json.RawMessage {
	out := []json.RawMessage{}
	for _, raw := range rules {
		if _, ok := IsEmailRule(raw); !ok {
			out = append(out, raw)
		}
	}
	return out
}

// SameExceptEmails is canonical-JSON equality of name, exclude, require and the non-email include rules in order.
func SameExceptEmails(a, b Group) bool {
	sameDefault := a.IsDefault == nil && b.IsDefault == nil ||
		a.IsDefault != nil && b.IsDefault != nil && *a.IsDefault == *b.IsDefault
	return a.Name == b.Name && sameDefault &&
		sameRules(a.Exclude, b.Exclude) &&
		sameRules(a.Require, b.Require) &&
		sameRules(nonEmailRules(a.Include), nonEmailRules(b.Include))
}
