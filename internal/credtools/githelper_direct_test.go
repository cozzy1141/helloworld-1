package credtools

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

// CRED-DIRECT-S1: when BRIDGE_CRED_DIRECT=on, a github.com credential request
// is exchanged at the capability broker for a short-lived, single-repo
// installation token. Default off; the capability token is only sent to the
// broker host, never to github.com.

const (
	fakeMintToken = "ghs_fakeinstallationtoken0123456789abcdef"
	githubReq     = "protocol=https\nhost=github.com\npath=stickland1101/bridge.git\n\n"
)

func fakeDirectBroker(t *testing.T, status int, resp string, calls *int32, gotAuth, gotBody *string) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(calls, 1)
		*gotAuth = r.Header.Get("Authorization")
		raw := new(bytes.Buffer)
		_, _ = raw.ReadFrom(r.Body)
		*gotBody = raw.String()
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_, _ = w.Write([]byte(resp))
	}))
	t.Cleanup(srv.Close)
	return srv
}

func TestDirectHelperDefaultOffNeverMints(t *testing.T) {
	var calls int32
	var auth, body string
	srv := fakeDirectBroker(t, http.StatusOK, `{"token":"`+fakeMintToken+`","op":"fetch","repo":"stickland1101/bridge"}`, &calls, &auth, &body)
	env := map[string]string{
		"BRIDGE_CRED_TOKEN": fakeCBT,
		"BRIDGE_CRED_URL":   srv.URL + "/v1/cred",
	}
	if out := runHelper(t, env, githubReq); out != "" {
		t.Fatalf("default-off direct helper wrote %q", out)
	}
	if atomic.LoadInt32(&calls) != 0 {
		t.Fatal("default-off helper called the mint endpoint")
	}
}

func TestDirectHelperFetchMintsViaBroker(t *testing.T) {
	var calls int32
	var auth, body string
	expires := "2026-12-22T16:30:00Z"
	srv := fakeDirectBroker(t, http.StatusOK,
		`{"token":"`+fakeMintToken+`","op":"fetch","repo":"stickland1101/bridge","expires_at":"`+expires+`"}`,
		&calls, &auth, &body)
	env := map[string]string{
		"BRIDGE_CRED_TOKEN":     fakeCBT,
		"BRIDGE_CRED_URL":       srv.URL + "/v1/cred",
		"BRIDGE_CRED_DIRECT":    "on",
		"BRIDGE_CRED_DIRECT_OP": "fetch",
	}
	out := runHelper(t, env, githubReq)
	want := "username=x-access-token\npassword=" + fakeMintToken + "\n"
	if out != want {
		t.Fatalf("direct helper output = %q, want %q", out, want)
	}
	if atomic.LoadInt32(&calls) != 1 {
		t.Fatalf("mint calls = %d, want 1", calls)
	}
	if auth != "Bearer "+fakeCBT {
		t.Fatalf("mint Authorization = %q, want broker capability bearer", auth)
	}
	var req map[string]any
	if err := json.Unmarshal([]byte(body), &req); err != nil {
		t.Fatalf("mint body: %v (%q)", err, body)
	}
	if req["repo"] != "stickland1101/bridge" || req["op"] != "fetch" {
		t.Fatalf("mint request = %v, want repo stickland1101/bridge op fetch", req)
	}
	// The capability token must never be handed to github.com: the helper
	// output for a github.com request is the minted installation token only.
	if strings.Contains(out, fakeCBT) {
		t.Fatal("helper leaked the capability token to github.com")
	}
}

func TestDirectHelperPushUsesPushOp(t *testing.T) {
	var calls int32
	var auth, body string
	srv := fakeDirectBroker(t, http.StatusOK,
		`{"token":"`+fakeMintToken+`","op":"push","repo":"stickland1101/bridge"}`,
		&calls, &auth, &body)
	env := map[string]string{
		"BRIDGE_CRED_TOKEN":     fakeCBT,
		"BRIDGE_CRED_URL":       srv.URL + "/v1/cred",
		"BRIDGE_CRED_DIRECT":    "on",
		"BRIDGE_CRED_DIRECT_OP": "push",
	}
	out := runHelper(t, env, githubReq)
	if out != "username=x-access-token\npassword="+fakeMintToken+"\n" {
		t.Fatalf("direct push helper output = %q", out)
	}
	var req map[string]any
	_ = json.Unmarshal([]byte(body), &req)
	if req["op"] != "push" || req["repo"] != "stickland1101/bridge" {
		t.Fatalf("push mint request = %v", req)
	}
}

func TestDirectHelperFailsClosed(t *testing.T) {
	cases := []struct {
		name   string
		status int
		resp   string
		env    map[string]string
		req    string
	}{
		{name: "broker 403", status: http.StatusForbidden, resp: `{"code":"op-not-authorized"}`, req: githubReq},
		{name: "broker 500", status: http.StatusInternalServerError, resp: `{"code":"upstream-error"}`, req: githubReq},
		{name: "empty token", status: http.StatusOK, resp: `{"token":"","op":"fetch","repo":"stickland1101/bridge"}`, req: githubReq},
		{name: "wrong repo response", status: http.StatusOK, resp: `{"token":"` + fakeMintToken + `","op":"fetch","repo":"acme/other"}`, req: githubReq},
		{name: "wrong op response", status: http.StatusOK, resp: `{"token":"` + fakeMintToken + `","op":"push","repo":"stickland1101/bridge"}`, req: githubReq},
		{name: "bad op env", status: http.StatusOK, resp: `{"token":"` + fakeMintToken + `","op":"admin","repo":"stickland1101/bridge"}`, req: githubReq},
		{name: "no token", status: http.StatusOK, resp: `{"token":"` + fakeMintToken + `","op":"fetch","repo":"stickland1101/bridge"}`, req: githubReq},
		{name: "other host", status: http.StatusOK, resp: `{"token":"` + fakeMintToken + `","op":"fetch","repo":"stickland1101/bridge"}`, req: "protocol=https\nhost=example.com\npath=a/b.git\n\n"},
		{name: "missing repo path", status: http.StatusOK, resp: `{"token":"` + fakeMintToken + `","op":"fetch","repo":"stickland1101/bridge"}`, req: "protocol=https\nhost=github.com\n\n"},
		{name: "bad broker url", status: http.StatusOK, resp: `{"token":"` + fakeMintToken + `","op":"fetch","repo":"stickland1101/bridge"}`, req: githubReq},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var calls int32
			var auth, body string
			srv := fakeDirectBroker(t, tc.status, tc.resp, &calls, &auth, &body)
			env := map[string]string{
				"BRIDGE_CRED_TOKEN":     fakeCBT,
				"BRIDGE_CRED_URL":       srv.URL + "/v1/cred",
				"BRIDGE_CRED_DIRECT":    "on",
				"BRIDGE_CRED_DIRECT_OP": "fetch",
			}
			for k, v := range tc.env {
				env[k] = v
			}
			if tc.name == "bad op env" {
				env["BRIDGE_CRED_DIRECT_OP"] = "admin"
			}
			if tc.name == "no token" {
				delete(env, "BRIDGE_CRED_TOKEN")
			}
			if tc.name == "bad broker url" {
				env["BRIDGE_CRED_URL"] = ":::not-a-url"
			}
			var out bytes.Buffer
			if code := RunGitHelper([]string{"get"}, fakeEnv(env), strings.NewReader(tc.req), &out); code != 0 {
				t.Fatalf("helper exit = %d, want 0", code)
			}
			if out.Len() != 0 {
				t.Fatalf("fail-closed helper wrote %q", out.String())
			}
			if tc.name == "bad op env" && atomic.LoadInt32(&calls) != 0 {
				t.Fatal("invalid op env called broker")
			}
		})
	}
}

func TestDirectHelperDoesNotSendCapabilityToGitHubHost(t *testing.T) {
	var calls int32
	var auth, body string
	srv := fakeDirectBroker(t, http.StatusOK, `{"token":"`+fakeMintToken+`","op":"fetch","repo":"stickland1101/bridge"}`, &calls, &auth, &body)
	env := map[string]string{
		"BRIDGE_CRED_TOKEN":     fakeCBT,
		"BRIDGE_CRED_URL":       srv.URL + "/v1/cred",
		"BRIDGE_CRED_DIRECT":    "on",
		"BRIDGE_CRED_DIRECT_OP": "fetch",
	}
	// Broker-host request still gets the capability token (push through broker).
	brokerReq := "protocol=https\nhost=" + strings.TrimPrefix(strings.Split(srv.URL, "//")[1], "/") + "\n\n"
	if out := runHelper(t, env, brokerReq); out != "username=x-access-token\npassword="+fakeCBT+"\n" {
		t.Fatalf("broker-host helper output = %q", out)
	}
	if atomic.LoadInt32(&calls) != 0 {
		t.Fatal("broker-host request should not call mint endpoint")
	}
}
