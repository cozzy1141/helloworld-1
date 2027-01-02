package deployagent

// Mutation-hardening tests (PR slow lane gremlins 72.53 < 90):
// exact-value assertions for defaults, argv, ordering and branches.

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestConfigExactDefaultsAndOverrides(t *testing.T) {
	cfg := ConfigFromEnv(func(string) string { return "" })
	base := "/home/collin/.local/state/bridge/deploy-agent"
	if cfg.SourceKind != "file" || cfg.ClaimDir != base+"/claims" ||
		cfg.ReceiptDir != base+"/receipts" || cfg.StatePath != base+"/state.json" ||
		cfg.DisableFile != base+"/disabled" || cfg.Disabled || cfg.Once ||
		cfg.HealthzURL != "http://127.0.0.1:8767/healthz" ||
		cfg.DashURL != "http://127.0.0.1:8767/" || cfg.DashNeedle != "" ||
		cfg.BrokerURL != "" || cfg.Interval != 30*time.Second {
		t.Fatalf("defaults=%+v", cfg)
	}
	env := map[string]string{
		"DEPLOY_AGENT_SOURCE": "broker", "DEPLOY_AGENT_CLAIM_DIR": "/c",
		"DEPLOY_AGENT_RECEIPT_DIR": "/r", "DEPLOY_AGENT_STATE": "/s.json",
		"DEPLOY_AGENT_DISABLE_FILE": "/d", "DEPLOY_AGENT_HEALTHZ_URL": "http://h/hz",
		"DEPLOY_AGENT_DASH_URL": "http://d/", "DEPLOY_AGENT_DASH_NEEDLE": "needle",
		"DEPLOY_AGENT_BROKER_URL": "http://broker", "DEPLOY_AGENT_DISABLED": "1",
		"DEPLOY_AGENT_ONCE": "1", "DEPLOY_AGENT_INTERVAL": "7s",
	}
	cfg = ConfigFromEnv(func(k string) string { return env[k] })
	if cfg.SourceKind != "broker" || cfg.ClaimDir != "/c" || cfg.ReceiptDir != "/r" ||
		cfg.StatePath != "/s.json" || cfg.DisableFile != "/d" ||
		cfg.HealthzURL != "http://h/hz" || cfg.DashURL != "http://d/" ||
		cfg.DashNeedle != "needle" || cfg.BrokerURL != "http://broker" ||
		!cfg.Disabled || !cfg.Once || cfg.Interval != 7*time.Second {
		t.Fatalf("overrides=%+v", cfg)
	}
	for _, bad := range []string{"0s", "-5s", "junk"} {
		env["DEPLOY_AGENT_INTERVAL"] = bad
		env["DEPLOY_AGENT_DISABLED"] = "true"
		env["DEPLOY_AGENT_ONCE"] = "0"
		cfg = ConfigFromEnv(func(k string) string { return env[k] })
		if cfg.Interval != 30*time.Second || cfg.Disabled || cfg.Once {
			t.Fatalf("bad interval %q cfg=%+v", bad, cfg)
		}
	}
}

func TestNewAgentExactWiring(t *testing.T) {
	cfg := Config{SourceKind: "file", ClaimDir: "/c", ReceiptDir: "/r",
		StatePath: "/s.json", DisableFile: "/d", Disabled: true,
		HealthzURL: "http://h/hz", DashURL: "http://d/", DashNeedle: "n"}
	a := cfg.NewAgent()
	if a.ReceiptDir != "/r" || a.StatePath != "/s.json" || !a.Disabled ||
		a.DisableFile != "/d" || a.HealthzURL != "http://h/hz" ||
		a.DashURL != "http://d/" || a.DashNeedle != "n" ||
		a.CanaryAttempts != 5 || a.CanaryInterval != 3*time.Second ||
		a.Fetch == nil || a.Runner == nil {
		t.Fatalf("agent=%+v", a)
	}
	if _, ok := a.Runner.(ExecRunner); !ok {
		t.Fatalf("runner=%T", a.Runner)
	}
	reg := DefaultRegistry()
	if len(reg) != 3 || reg["dash"].Container != "bridge-dash" ||
		reg["relay"].Container != "bridge-relay" ||
		reg["control"].Container != "bridge-cred-broker" {
		t.Fatalf("registry=%v", reg)
	}
	if _, ok := reg["mcp"]; ok {
		t.Fatal("mcp must not be deployable")
	}
}

func TestStatusLineExact(t *testing.T) {
	canary := map[string]bool{"healthz": true, "dash": false, "true_row": true}
	got := StatusLine(Receipt{Status: "deployed", Trunk: "t@b",
		Digest: digestNew, Canary: canary})
	want := "pipeline_deploy_ok t@b " + digestNew[:19] +
		" canary healthz=ok dash=FAIL true_row=ok"
	if got != want {
		t.Fatalf("got %q want %q", got, want)
	}
	got = StatusLine(Receipt{Status: "noop", Digest: digestNew, Canary: canary})
	if !strings.HasPrefix(got, "pipeline: 无变化（同 digest "+digestNew[:19]+"）canary ") {
		t.Fatalf("noop=%q", got)
	}
	got = StatusLine(Receipt{Status: "unsupported",
		UnsupportedComponents: []string{"mcp", "nope"}})
	if got != "pipeline: unsupported mcp,nope" {
		t.Fatalf("unsupported=%q", got)
	}
	got = StatusLine(Receipt{Status: "failed", Digest: digestNew, Reason: "pull x"})
	if got != "pipeline: failed "+digestNew[:19]+" pull x" {
		t.Fatalf("failed=%q", got)
	}
	got = StatusLine(Receipt{Status: "deployed", Digest: "sha256:short"})
	if !strings.Contains(got, "canary n/a") {
		t.Fatalf("badge=%q", got)
	}
}

func TestReceiptAndStateExactFields(t *testing.T) {
	r := &fakeRunner{exists: map[string]bool{"bridge-dash": true}}
	a, logs := newAgent(t, &fakeSource{claims: []ClaimTicket{ticket("dash")}}, r, okFetch)
	seedState(t, a, "dash", digestPrev)
	receipts, err := a.RunOnce(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	rc := receipts[0]
	if rc.TicketID != "ticket-1" || rc.RowID != "pipeline-deploy-agent" ||
		rc.Trunk != "cozzy1141/helloworld-1@feature-bridge" ||
		rc.SHA != strings.Repeat("c", 40) ||
		rc.Image != "ghcr.io/cozzy1141/helloworld-bridge-control" ||
		rc.Digest != digestNew || rc.PreviousDigest != digestPrev ||
		len(rc.Components) != 1 || rc.Components[0] != "dash" ||
		rc.TS != "2026-01-01T00:00:00Z" {
		t.Fatalf("receipt=%+v", rc)
	}
	st := readState(t, a)
	if st.LastEvent != EventDeployOK || st.LastTicketID != "ticket-1" ||
		st.Components["dash"].Container != "bridge-dash" ||
		st.Components["dash"].UpdatedAt != "2026-01-01T00:00:00Z" ||
		st.UpdatedAt != "2026-01-01T00:00:00Z" {
		t.Fatalf("state=%+v", st)
	}
	// fake inspect output is unparseable: param-copy fallback is logged
	// (named, not silent) before the deploy_ok status line.
	if len(*logs) != 2 || !strings.Contains((*logs)[0], "inspect bridge-dash unparseable") ||
		!strings.Contains((*logs)[1], "pipeline_deploy_ok") {
		t.Fatalf("logs=%v", *logs)
	}
	data, err := os.ReadFile(filepath.Join(a.ReceiptDir, "receipt-ticket-1.json"))
	if err != nil {
		t.Fatal(err)
	}
	var fromFile Receipt
	if err := json.Unmarshal(data, &fromFile); err != nil || fromFile.Event != rc.Event {
		t.Fatalf("file receipt=%+v err=%v", fromFile, err)
	}
}

func TestDeployCallOrderingExact(t *testing.T) {
	r := &fakeRunner{exists: map[string]bool{"bridge-dash": true, "bridge-relay": true}}
	a, _ := newAgent(t, &fakeSource{claims: []ClaimTicket{ticket("dash", "relay")}}, r, okFetch)
	seedState(t, a, "dash", digestPrev)
	if _, err := a.RunOnce(context.Background()); err != nil {
		t.Fatal(err)
	}
	j := r.joined()
	order := []string{
		"docker pull ghcr.io/cozzy1141/helloworld-bridge-control@" + digestNew,
		"docker inspect bridge-dash",
		"docker stop bridge-dash",
		"docker rename bridge-dash bridge-dash-bak",
		"docker run -d --name bridge-dash",
		"docker pull ghcr.io/cozzy1141/helloworld-bridge-control@" + digestNew,
		"docker rename bridge-relay bridge-relay-bak",
		"docker run -d --name bridge-relay --restart unless-stopped " +
			"ghcr.io/cozzy1141/helloworld-bridge-control@" + digestNew,
	}
	pos := -1
	for _, want := range order {
		idx := strings.Index(j[pos+1:], want)
		if idx < 0 {
			t.Fatalf("missing/out-of-order %q in:\n%s", want, j)
		}
		pos += 1 + idx
	}
}

func TestRollbackReverseOrderAndReason(t *testing.T) {
	r := &fakeRunner{exists: map[string]bool{"bridge-dash": true, "bridge-relay": true}}
	fetch := func(context.Context, string) (int, string, error) { return 500, "x", nil }
	a, _ := newAgent(t, &fakeSource{claims: []ClaimTicket{ticket("dash", "relay")}}, r, fetch)
	seedState(t, a, "dash", digestPrev)
	receipts, _ := a.RunOnce(context.Background())
	rc := receipts[0]
	if rc.Reason != "canary failed: dash,healthz" {
		t.Fatalf("reason=%q canary=%v", rc.Reason, rc.Canary)
	}
	j := r.joined()
	relayBack := strings.Index(j, "docker rename bridge-relay-bak bridge-relay")
	dashBack := strings.Index(j, "docker rename bridge-dash-bak bridge-dash")
	if relayBack < 0 || dashBack < relayBack {
		t.Fatalf("rollback not reverse order:\n%s", j)
	}
}

func TestCanaryBranches(t *testing.T) {
	mk := func(fetch Fetcher) *Agent {
		a, _ := newAgent(t, &fakeSource{}, &fakeRunner{exists: map[string]bool{}}, fetch)
		return a
	}
	// dash 401 login page with needle passes; without needle fails.
	a := mk(func(context.Context, string) (int, string, error) {
		return 401, "bridge dash login", nil
	})
	if !a.canaryOne(context.Background(), "dash") {
		t.Fatal("401+needle must pass")
	}
	a = mk(func(context.Context, string) (int, string, error) {
		return 401, "other", nil
	})
	if a.canaryOne(context.Background(), "dash") {
		t.Fatal("401 without needle must fail")
	}
	// healthz non-200 and fetch error fail.
	a = mk(func(context.Context, string) (int, string, error) { return 201, "", nil })
	if a.canaryOne(context.Background(), "healthz") {
		t.Fatal("201 healthz must fail")
	}
	a = mk(func(context.Context, string) (int, string, error) {
		return 0, "", errors.New("down")
	})
	if a.canaryOne(context.Background(), "healthz") ||
		a.canaryOne(context.Background(), "dash") {
		t.Fatal("fetch error must fail")
	}
	// empty needle: non-empty body passes, empty fails.
	a = mk(func(context.Context, string) (int, string, error) { return 200, "x", nil })
	a.DashNeedle = ""
	if !a.canaryOne(context.Background(), "dash") {
		t.Fatal("empty needle + body must pass")
	}
	a = mk(func(context.Context, string) (int, string, error) { return 200, "", nil })
	a.DashNeedle = ""
	if a.canaryOne(context.Background(), "dash") {
		t.Fatal("empty body must fail")
	}
	// true_row probe cleans up after itself.
	a = mk(okFetch)
	if !a.canaryOne(context.Background(), "true_row") {
		t.Fatal("true_row probe must pass")
	}
	if _, err := os.Stat(filepath.Join(a.ReceiptDir, ".true-row-probe")); !os.IsNotExist(err) {
		t.Fatalf("probe not cleaned: %v", err)
	}
	if a.canaryOne(context.Background(), "bogus") {
		t.Fatal("unknown check must fail closed")
	}
	// default checks when ticket lists none: all three run.
	got := a.canary(context.Background(), ClaimTicket{})
	if len(got) != 3 || !got["healthz"] || !got["dash"] || !got["true_row"] {
		t.Fatalf("default canary=%v", got)
	}
}

func TestCanaryAttemptsAndSleep(t *testing.T) {
	n := 0
	fetch := func(_ context.Context, url string) (int, string, error) {
		if strings.Contains(url, "healthz") {
			n++
			return 503, "", nil
		}
		return okFetch(context.Background(), url)
	}
	a, _ := newAgent(t, &fakeSource{}, &fakeRunner{exists: map[string]bool{}}, fetch)
	a.CanaryAttempts = 0 // default 5
	a.CanaryInterval = 123 * time.Millisecond
	var sleeps []time.Duration
	a.Sleep = func(d time.Duration) { sleeps = append(sleeps, d) }
	got := a.canary(context.Background(), ClaimTicket{CanaryChecks: []string{"healthz"}})
	if got["healthz"] || n != 5 || len(sleeps) != 4 {
		t.Fatalf("got=%v n=%d sleeps=%v", got, n, sleeps)
	}
	for _, d := range sleeps {
		if d != 123*time.Millisecond {
			t.Fatalf("sleep=%v", d)
		}
	}
}

func TestNoopCanaryFailed(t *testing.T) {
	r := &fakeRunner{exists: map[string]bool{"bridge-dash": true}}
	fetch := func(context.Context, string) (int, string, error) { return 500, "", nil }
	a, _ := newAgent(t, &fakeSource{claims: []ClaimTicket{ticket("dash")}}, r, fetch)
	seedState(t, a, "dash", digestNew)
	receipts, _ := a.RunOnce(context.Background())
	rc := receipts[0]
	if rc.Status != "noop_canary_failed" || !rc.Noop || rc.Event != "" ||
		!strings.Contains(rc.Reason, "dash,healthz") || len(r.calls) != 0 {
		t.Fatalf("receipt=%+v calls=%s", rc, r.joined())
	}
}

func TestRejectedKindAndPredeclaredUnsupported(t *testing.T) {
	tk := ticket("dash", "mcp")
	tk.Kind = "something_else"
	a, _ := newAgent(t, &fakeSource{claims: []ClaimTicket{tk}},
		&fakeRunner{exists: map[string]bool{}}, okFetch)
	receipts, _ := a.RunOnce(context.Background())
	if receipts[0].Status != "rejected" ||
		!strings.Contains(receipts[0].Reason, "something_else") {
		t.Fatalf("receipt=%+v", receipts[0])
	}
	// predeclared unsupported retained once, deduped with component list
	tk = ticket("dash", "mcp")
	tk.UnsupportedComponents = []string{"mcp", "predeclared"}
	r := &fakeRunner{exists: map[string]bool{"bridge-dash": true}}
	a, _ = newAgent(t, &fakeSource{claims: []ClaimTicket{tk}}, r, okFetch)
	seedState(t, a, "dash", digestPrev)
	receipts, _ = a.RunOnce(context.Background())
	if strings.Join(receipts[0].UnsupportedComponents, ",") != "mcp,predeclared" {
		t.Fatalf("unsupported=%v", receipts[0].UnsupportedComponents)
	}
}

type errSource struct{ ackErr error }

func (s errSource) Claims(context.Context) ([]ClaimTicket, error) {
	return []ClaimTicket{ticket("dash")}, nil
}
func (s errSource) Ack(context.Context, ClaimTicket) error { return s.ackErr }

type claimsErrSource struct{}

func (claimsErrSource) Claims(context.Context) ([]ClaimTicket, error) {
	return nil, errors.New("source down")
}
func (claimsErrSource) Ack(context.Context, ClaimTicket) error { return nil }

func TestSourceAndAckErrors(t *testing.T) {
	a, _ := newAgent(t, claimsErrSource{}, &fakeRunner{exists: map[string]bool{}}, okFetch)
	if _, err := a.RunOnce(context.Background()); err == nil ||
		!strings.Contains(err.Error(), "source down") {
		t.Fatalf("err=%v", err)
	}
	r := &fakeRunner{exists: map[string]bool{"bridge-dash": true}}
	a, logs := newAgent(t, errSource{ackErr: errors.New("ack boom")}, r, okFetch)
	seedState(t, a, "dash", digestPrev)
	receipts, err := a.RunOnce(context.Background())
	if err != nil || len(receipts) != 1 || receipts[0].Status != "deployed" {
		t.Fatalf("receipts=%v err=%v", receipts, err)
	}
	if !strings.Contains(strings.Join(*logs, "\n"), "ack boom") {
		t.Fatalf("logs=%v", *logs)
	}
}

func TestMultipleClaimsAndFileSourceDetails(t *testing.T) {
	dir := t.TempDir()
	src := &FileClaimSource{Dir: dir}
	for name, tk := range map[string]ClaimTicket{
		"b.json": ticket("dash"), "a.json": ticket("relay"),
	} {
		tk.TicketID = strings.TrimSuffix(name, ".json")
		data, _ := json.Marshal(tk)
		if err := os.WriteFile(filepath.Join(dir, name), data, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	_ = os.WriteFile(filepath.Join(dir, "ignore.txt"), []byte("x"), 0o644)
	_ = os.MkdirAll(filepath.Join(dir, "sub.json"), 0o755)
	claims, err := src.Claims(context.Background())
	if err != nil || len(claims) != 2 || claims[0].TicketID != "a" ||
		claims[1].TicketID != "b" {
		t.Fatalf("claims=%v err=%v", claims, err)
	}
	if err := src.Ack(context.Background(), ClaimTicket{}); err != nil {
		t.Fatalf("ack empty path=%v", err)
	}
	if err := (&BrokerClaimSource{}).Ack(context.Background(), ticket("dash")); !errors.Is(err, ErrBrokerNotWired) {
		t.Fatalf("broker ack=%v", err)
	}
}

func TestSpecOverridesPartial(t *testing.T) {
	tk := ticket("dash")
	tk.ComponentSpecs = map[string]ComponentSpec{
		"dash": {Image: "example.com/other", RunArgs: []string{"--network", "host"}},
	}
	r := &fakeRunner{exists: map[string]bool{"bridge-dash": true}}
	a, _ := newAgent(t, &fakeSource{claims: []ClaimTicket{tk}}, r, okFetch)
	seedState(t, a, "dash", digestPrev)
	if _, err := a.RunOnce(context.Background()); err != nil {
		t.Fatal(err)
	}
	j := r.joined()
	if !strings.Contains(j, "docker pull example.com/other@"+digestNew) ||
		!strings.Contains(j, "--network host example.com/other@"+digestNew) ||
		!strings.Contains(j, "--name bridge-dash") {
		t.Fatalf("calls:\n%s", j)
	}
}

func TestValidateDigestBoundaries(t *testing.T) {
	for _, bad := range []string{
		"sha256:" + strings.Repeat("a", 63),
		"sha256:" + strings.Repeat("a", 65),
		strings.Repeat("a", 64),
		"sha256:" + strings.Repeat("g", 64),
		"SHA256:" + strings.Repeat("a", 64),
		"sha256:" + strings.Repeat("a", 64) + " ",
	} {
		if err := ValidateDigest(bad); err == nil {
			t.Fatalf("accepted %q", bad)
		}
	}
}

func TestExecRunnerOutputAndHTTPFetcherErrors(t *testing.T) {
	out, err := ExecRunner{}.Run(context.Background(), "echo", "hello-agent")
	if err != nil || !strings.Contains(out, "hello-agent") {
		t.Fatalf("out=%q err=%v", out, err)
	}
	_, err = ExecRunner{}.Run(context.Background(), "false")
	if err == nil || !strings.Contains(err.Error(), "false") {
		t.Fatalf("err=%v", err)
	}
	srv := httptest.NewServer(http.NotFoundHandler())
	defer srv.Close()
	status, _, err := HTTPFetcher(context.Background(), srv.URL)
	if err != nil || status != 404 {
		t.Fatalf("status=%d err=%v", status, err)
	}
	if _, _, err := HTTPFetcher(context.Background(), "://bad url"); err == nil {
		t.Fatal("bad url must error")
	}
}

func TestCorruptStateAndNestedDirs(t *testing.T) {
	r := &fakeRunner{exists: map[string]bool{"bridge-dash": true}}
	a, _ := newAgent(t, &fakeSource{claims: []ClaimTicket{ticket("dash")}}, r, okFetch)
	a.StatePath = filepath.Join(t.TempDir(), "deep", "nested", "state.json")
	if err := os.MkdirAll(filepath.Dir(a.StatePath), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(a.StatePath, []byte("{corrupt"), 0o644); err != nil {
		t.Fatal(err)
	}
	receipts, err := a.RunOnce(context.Background())
	if err != nil || receipts[0].Status != "deployed" {
		t.Fatalf("receipts=%v err=%v", receipts, err)
	}
	if got := readState(t, a).Components["dash"].Digest; got != digestNew {
		t.Fatalf("state=%s", got)
	}
}

func TestAgentNilHooks(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("bridge dash"))
	}))
	defer srv.Close()
	dir := t.TempDir()
	r := &fakeRunner{exists: map[string]bool{"bridge-dash": true}}
	a := &Agent{
		Source: &fakeSource{claims: []ClaimTicket{ticket("dash")}}, Runner: r,
		ReceiptDir: filepath.Join(dir, "receipts"),
		StatePath:  filepath.Join(dir, "state.json"),
		HealthzURL: srv.URL + "/healthz", DashURL: srv.URL + "/",
		DashNeedle: "bridge dash", CanaryAttempts: 1,
		// Logf/Now/Sleep/Fetch/Registry all nil: production defaults.
	}
	receipts, err := a.RunOnce(context.Background())
	if err != nil || receipts[0].Status != "deployed" || receipts[0].TS == "" {
		t.Fatalf("receipts=%v err=%v", receipts, err)
	}
}

func TestEmptyTicketIDReceiptName(t *testing.T) {
	tk := ticket("mcp")
	tk.TicketID = ""
	a, _ := newAgent(t, &fakeSource{claims: []ClaimTicket{tk}},
		&fakeRunner{exists: map[string]bool{}}, okFetch)
	if _, err := a.RunOnce(context.Background()); err != nil {
		t.Fatal(err)
	}
	files, _ := filepath.Glob(filepath.Join(a.ReceiptDir, "receipt-*.json"))
	if len(files) != 1 || !strings.Contains(filepath.Base(files[0]), "20260101T000000") {
		t.Fatalf("files=%v", files)
	}
}
