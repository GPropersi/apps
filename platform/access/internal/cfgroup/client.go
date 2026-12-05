package cfgroup

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"
)

const (
	// DefaultBaseURL is fixed in production; tests inject another through WithBaseURL.
	DefaultBaseURL = "https://api.cloudflare.com/client/v4"
	callTimeout    = 20 * time.Second
	maxBody        = 1 << 20
	redacted       = "[redacted]"
)

var (
	accountIDRe = regexp.MustCompile(`^[0-9a-f]{32}$`)
	groupIDRe   = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)
)

// ValidAccountID reports whether s is a 32-character lowercase hex Cloudflare account id.
func ValidAccountID(s string) bool { return accountIDRe.MatchString(s) }

// ValidGroupID reports whether s is a lowercase UUID Access group id.
func ValidGroupID(s string) bool { return groupIDRe.MatchString(s) }

// Client talks to the Cloudflare Access Group API. The token is unexported and never printed.
type Client struct {
	BaseURL string
	HTTP    *http.Client
	token   string
	logf    func(string)
}

// Option configures NewClient.
type Option func(*Client)

// WithBaseURL overrides the API base (tests only).
func WithBaseURL(u string) Option { return func(c *Client) { c.BaseURL = strings.TrimRight(u, "/") } }

// WithHTTPClient supplies the transport; redirects are still never followed.
func WithHTTPClient(h *http.Client) Option { return func(c *Client) { c.HTTP = h } }

// WithLog sends one line per call phase to f.
func WithLog(f func(string)) Option {
	return func(c *Client) {
		if f != nil {
			c.logf = f
		}
	}
}

// NewClient builds a client with a 20 s per-call timeout and no redirect following.
func NewClient(token string, opts ...Option) *Client {
	c := &Client{BaseURL: DefaultBaseURL, token: token, logf: func(string) {}}
	for _, o := range opts {
		o(c)
	}
	h := &http.Client{Timeout: callTimeout}
	if c.HTTP != nil {
		cp := *c.HTTP
		h = &cp
		h.Jar = nil
		if h.Timeout == 0 || h.Timeout > callTimeout {
			h.Timeout = callTimeout
		}
	}
	h.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	c.HTTP = h
	return c
}

// String and GoString keep the token out of %v, %+v and %#v.
func (c Client) String() string   { return "cfgroup.Client{BaseURL:" + c.BaseURL + "}" }
func (c Client) GoString() string { return c.String() }

func (c *Client) scrub(s string) string {
	if c.token == "" {
		return s
	}
	return strings.ReplaceAll(s, c.token, redacted)
}

type transportError struct {
	msg string
	err error
}

func (e *transportError) Error() string { return e.msg }
func (e *transportError) Unwrap() error { return e.err }

// Get reads the group.
func (c *Client) Get(ctx context.Context, accountID, groupID string) (Group, error) {
	return c.do(ctx, http.MethodGet, accountID, groupID, nil)
}

// Put replaces the group and returns what Cloudflare reports back.
func (c *Client) Put(ctx context.Context, accountID, groupID string, g Group) (Group, error) {
	body, err := encodePut(g)
	if err != nil {
		return Group{}, fmt.Errorf("cloudflare PUT: encode: %w", err)
	}
	return c.do(ctx, http.MethodPut, accountID, groupID, body)
}

type envelope struct {
	Success *bool           `json:"success"`
	Errors  []envelopeError `json:"errors"`
	Result  json.RawMessage `json:"result"`
}

type envelopeError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

func (c *Client) do(ctx context.Context, method, accountID, groupID string, body []byte) (Group, error) {
	if strings.TrimSpace(c.token) == "" || strings.IndexFunc(c.token, func(r rune) bool { return r <= ' ' || r == 0x7f }) >= 0 {
		return Group{}, fmt.Errorf("cloudflare %s: API token is empty or malformed", method)
	}
	if !ValidAccountID(accountID) || !ValidGroupID(groupID) {
		return Group{}, fmt.Errorf("cloudflare %s: account id must be 32 lowercase hex and group id a lowercase uuid", method)
	}
	endpoint := c.BaseURL + "/accounts/" + url.PathEscape(accountID) + "/access/groups/" + url.PathEscape(groupID)
	var rdr io.Reader
	if body != nil {
		rdr = bytes.NewReader(body)
	}
	req, err := http.NewRequestWithContext(ctx, method, endpoint, rdr)
	if err != nil {
		return Group{}, fmt.Errorf("cloudflare %s: build request: %s", method, c.scrub(err.Error()))
	}
	req.Header.Set("Authorization", "Bearer "+c.token)
	req.Header.Set("Accept", "application/json")
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}

	start := time.Now()
	c.logf("cloudflare " + method + ": start")
	resp, err := c.HTTP.Do(req)
	if err != nil {
		c.logf(c.scrub(fmt.Sprintf("cloudflare %s: end error %s: %v", method, time.Since(start).Round(time.Millisecond), err)))
		return Group{}, &transportError{msg: c.scrub(fmt.Sprintf("cloudflare %s: request failed: %v", method, err)), err: err}
	}
	defer resp.Body.Close()
	raw, readErr := io.ReadAll(io.LimitReader(resp.Body, maxBody+1))
	c.logf(fmt.Sprintf("cloudflare %s: end status=%d %s", method, resp.StatusCode, time.Since(start).Round(time.Millisecond)))
	if readErr != nil {
		return Group{}, &transportError{msg: c.scrub(fmt.Sprintf("cloudflare %s: read body: %v", method, readErr)), err: readErr}
	}
	if len(raw) > maxBody {
		return Group{}, fmt.Errorf("%w: body over %d bytes", ErrUnparseable, maxBody)
	}

	var env envelope
	parseErr := json.Unmarshal(raw, &env)
	ok2xx := resp.StatusCode >= 200 && resp.StatusCode < 300
	if !ok2xx || (parseErr == nil && env.Success != nil && !*env.Success) {
		apiErr := &APIError{Status: resp.StatusCode}
		if parseErr == nil {
			for _, e := range env.Errors {
				apiErr.Codes = append(apiErr.Codes, e.Code)
				apiErr.Messages = append(apiErr.Messages, c.scrub(e.Message))
			}
		}
		return Group{}, apiErr
	}
	if parseErr != nil || env.Success == nil {
		return Group{}, fmt.Errorf("%w: not a Cloudflare envelope", ErrUnparseable)
	}
	if len(env.Result) == 0 || bytes.Equal(bytes.TrimSpace(env.Result), []byte("null")) {
		return Group{}, fmt.Errorf("%w: missing result", ErrUnparseable)
	}
	g, err := decodeGroup(env.Result)
	if err != nil {
		return Group{}, err
	}
	if g.ID != groupID {
		return Group{}, ErrIDMismatch
	}
	return g, nil
}
