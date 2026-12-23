package channelhealth

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"
)

// shadowTestConfig builds an isolated three-member transfer chain:
// TEMP_MODEL -> subq -> STABLE_MODEL. It deliberately does not touch the
// default chain or any live binding.
func shadowTestConfig() *Config {
	cfg := DefaultConfig()
	cfg.StatePath = ""
	cfg.InboxRoot = ""
	cfg.Channels = []Channel{
		{
			ID: TempModelID, Provider: "temp_model",
			BaseURL: "https://temp.invalid/v1", Model: "temp-model",
			APIKeyRef: "$SHADOW_TEST_KEY", Placeholder: true,
		},
		{
			ID: "subq", Provider: "subq",
			BaseURL: "https://subq.invalid/v1", Model: "subq-model",
			APIKeyRef: "$SHADOW_TEST_KEY",
		},
		{
			ID: StableModelID, Provider: DefaultStableProvider,
			BaseURL: "https://stable.invalid/v1", Model: DefaultStableModel,
			APIKeyRef: "$SHADOW_TEST_KEY", Paid: true,
		},
	}
	return &cfg
}

func shadowLookup(string) (string, bool) { return "shadow-test-secret", true }

func shadowState(now time.Time) *StateFile {
	st := newState()
	st.Channels[TempModelID] = &ChannelState{
		ID: TempModelID, State: CircuitOpen, Classification: ClassRateLimited,
		ConsecutiveFailures: 2, LastProbeAtMS: nowMS(now), ObservedPass: true, Quota: 1,
	}
	st.Channels["subq"] = &ChannelState{
		ID: "subq", State: CircuitOpen, Classification: ClassAuthDisabled,
		ConsecutiveFailures: 1, LastProbeAtMS: nowMS(now),
	}
	st.Channels[StableModelID] = &ChannelState{
		ID: StableModelID, State: CircuitClosed, Classification: ClassOK,
		LastProbeAtMS: nowMS(now),
	}
	return st
}

func TestShadowChainIsTempSubqStable(t *testing.T) {
	want := []string{TempModelID, "subq", StableModelID}
	if got := ShadowChainIDs(); !reflect.DeepEqual(got, want) {
		t.Fatalf("ShadowChainIDs() = %v, want %v", got, want)
	}
}

// TestShadowClassificationPolicy pins the errclass policy carried into the
// shadow row: 401/402 after one, 429/503 after two, 504 bounded, 400 never
// counted.
func TestShadowClassificationPolicy(t *testing.T) {
	cases := []struct {
		name      string
		status    int
		wantClass Classification
		wantAfter int
		wantCount bool
		wantRetry int
	}{
		{"401_auth_one", 401, ClassAuthDisabled, 1, true, 1},
		{"402_payment_one", 402, ClassAuthDisabled, 1, true, 1},
		{"429_rate_two", 429, ClassRateLimited, 2, true, 1},
		{"503_upstream_two", 503, ClassUpstreamDown, 2, true, 1},
		{"504_bounded", 504, ClassTimeout, 2, true, DefaultBoundedAttempts},
		{"400_not_counted", 400, ClassBadRequest, 0, false, 1},
		{"ok", 200, ClassOK, 0, false, 1},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := ClassifyHTTP(tc.status, "")
			if got.Class != tc.wantClass || got.TransferAfter != tc.wantAfter ||
				got.CountBreaker != tc.wantCount || got.MaxAttempts != tc.wantRetry {
				t.Fatalf("ClassifyHTTP(%d) = %+v, want class=%s after=%d count=%v retry=%d",
					tc.status, got, tc.wantClass, tc.wantAfter, tc.wantCount, tc.wantRetry)
			}
		})
	}
}

// TestShadowClassificationTransfers is the fail-first fixture for the S2
// checkpoint. Before the shadow API exists this file does not compile; after
// the minimal implementation it must report the classification-driven transfer
// from TEMP_MODEL to subq and from subq to STABLE_MODEL, and select STABLE.
func TestShadowClassificationTransfers(t *testing.T) {
	now := time.Date(2026, 12, 23, 6, 0, 0, 0, time.UTC)
	cfg := shadowTestConfig()
	st := shadowState(now)

	d := BuildShadowDecision(cfg, st, TaskNormal, now, shadowLookup)
	if !d.Shadow || d.Applied {
		t.Fatalf("shadow decision must be shadow=true applied=false: %+v", d)
	}
	if d.Selected != StableModelID {
		t.Fatalf("selected = %q, want %s", d.Selected, StableModelID)
	}
	if got, want := d.Chain, []string{TempModelID, "subq", StableModelID}; !reflect.DeepEqual(got, want) {
		t.Fatalf("chain = %v, want %v", got, want)
	}
	if len(d.Members) != 3 || len(d.Transfers) != 2 {
		t.Fatalf("members/transfers = %d/%d, want 3/2: %+v", len(d.Members), len(d.Transfers), d)
	}
	if m := d.Members[0]; m.ID != TempModelID || m.Healthy || m.TransferAfter != 2 || !m.CountBreaker {
		t.Fatalf("temp member = %+v, want unhealthy rate_limited transfer_after=2 counted", m)
	}
	if tr := d.Transfers[0]; tr.From != TempModelID || tr.To != "subq" || !tr.WouldTransfer ||
		tr.FromClassification != ClassRateLimited || !strings.Contains(tr.Reason, "rate_limited") {
		t.Fatalf("temp->subq transfer = %+v", tr)
	}
	if tr := d.Transfers[1]; tr.From != "subq" || tr.To != StableModelID || !tr.WouldTransfer ||
		tr.FromClassification != ClassAuthDisabled || !strings.Contains(tr.Reason, "auth_disabled") {
		t.Fatalf("subq->STABLE transfer = %+v", tr)
	}
}

// TestShadowBelowThresholdHolds pins that a transient classification below its
// consecutive-failure threshold is still usable, so the shadow log records a
// hold instead of a transfer.
func TestShadowBelowThresholdHolds(t *testing.T) {
	now := time.Date(2026, 12, 23, 6, 5, 0, 0, time.UTC)
	cfg := shadowTestConfig()
	st := newState()
	st.Channels[TempModelID] = &ChannelState{
		ID: TempModelID, State: CircuitClosed, Classification: ClassRateLimited,
		ConsecutiveFailures: 1, LastProbeAtMS: nowMS(now), ObservedPass: true, Quota: 1,
	}
	st.Channels["subq"] = &ChannelState{
		ID: "subq", State: CircuitClosed, Classification: ClassOK, LastProbeAtMS: nowMS(now),
	}
	st.Channels[StableModelID] = &ChannelState{
		ID: StableModelID, State: CircuitClosed, Classification: ClassOK, LastProbeAtMS: nowMS(now),
	}

	d := BuildShadowDecision(cfg, st, TaskP0, now, shadowLookup)
	if !d.Members[0].Healthy || d.Selected != TempModelID {
		t.Fatalf("below-threshold temp must stay selected: %+v", d)
	}
	if d.Transfers[0].WouldTransfer {
		t.Fatalf("below-threshold temp must not transfer: %+v", d.Transfers[0])
	}
	if d.Transfers[0].Reason != "healthy_hold" {
		t.Fatalf("hold reason = %q", d.Transfers[0].Reason)
	}

	// 400 is recorded but is not breaker evidence: the member stays usable.
	bad := newState()
	bad.Channels[TempModelID] = &ChannelState{
		ID: TempModelID, State: CircuitClosed, Classification: ClassBadRequest,
		LastProbeAtMS: nowMS(now), ObservedPass: true, Quota: 1,
	}
	bd := BuildShadowDecision(cfg, bad, TaskNormal, now, shadowLookup)
	if m := bd.Members[0]; !m.Healthy || m.CountBreaker || m.TransferAfter != 0 {
		t.Fatalf("400 member must stay healthy and uncounted: %+v", m)
	}
}

// TestShadowNeverMutatesStateOrStableBinding is the safety contract: the
// shadow view and its log are observational only.
func TestShadowNeverMutatesStateOrStableBinding(t *testing.T) {
	now := time.Date(2026, 12, 23, 6, 10, 0, 0, time.UTC)
	cfg := shadowTestConfig()
	st := shadowState(now)
	stateBefore, err := json.Marshal(st)
	if err != nil {
		t.Fatal(err)
	}
	bindingBefore := cfg.Channels[2]
	logPath := filepath.Join(t.TempDir(), "shadow.jsonl")

	d := BuildShadowDecision(cfg, st, TaskNormal, now, shadowLookup)
	if err := AppendShadowDecisionLog(logPath, d); err != nil {
		t.Fatal(err)
	}

	stateAfter, err := json.Marshal(st)
	if err != nil {
		t.Fatal(err)
	}
	if string(stateBefore) != string(stateAfter) {
		t.Fatalf("shadow mutated state:\nbefore=%s\nafter=%s", stateBefore, stateAfter)
	}
	if cfg.Channels[2] != bindingBefore {
		t.Fatalf("shadow mutated STABLE binding: before=%+v after=%+v", bindingBefore, cfg.Channels[2])
	}
	if d.StableModelBinding != DefaultStableModelRef {
		t.Fatalf("stable binding in log = %q, want %q", d.StableModelBinding, DefaultStableModelRef)
	}
}

// TestShadowDecisionLogRealRows verifies the JSONL line is a real decision row
// (not an empty placeholder): it parses back with three members and two
// transfers, keeps the shadow invariants, is private, and carries a cutover
// exit inside the accepted 12-25h band for a fresh run.
func TestShadowDecisionLogRealRows(t *testing.T) {
	now := time.Date(2026, 12, 23, 6, 15, 0, 0, time.UTC)
	cfg := shadowTestConfig()
	st := shadowState(now)
	logPath := filepath.Join(t.TempDir(), "nested", "shadow.jsonl")

	d := BuildShadowDecision(cfg, st, TaskNormal, now, shadowLookup)
	if delta := d.CutoverExitAtMS - d.GeneratedAtMS; delta < int64(12*time.Hour/time.Millisecond) || delta > int64(25*time.Hour/time.Millisecond) {
		t.Fatalf("fresh shadow exit delta = %dms, want within 12-25h", delta)
	}
	if d.CutoverMaxMS != int64(HardMaxShadowWindow/time.Millisecond) || d.CutoverOverdue {
		t.Fatalf("fresh cutover metadata = max:%d overdue:%v", d.CutoverMaxMS, d.CutoverOverdue)
	}
	if err := AppendShadowDecisionLog(logPath, d); err != nil {
		t.Fatal(err)
	}

	fi, err := os.Stat(logPath)
	if err != nil {
		t.Fatal(err)
	}
	if fi.Mode().Perm() != 0o600 {
		t.Fatalf("log mode = %o, want 600", fi.Mode().Perm())
	}
	raw, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSpace(string(raw)), "\n")
	if len(lines) != 1 {
		t.Fatalf("log lines = %d, want 1", len(lines))
	}
	var got ShadowDecision
	if err := json.Unmarshal([]byte(lines[0]), &got); err != nil {
		t.Fatalf("log line is not valid JSON: %v: %q", err, lines[0])
	}
	if !got.Shadow || got.Applied || got.Selected != StableModelID {
		t.Fatalf("log row lost shadow invariants: %+v", got)
	}
	if len(got.Members) != 3 || len(got.Transfers) != 2 {
		t.Fatalf("log row is not a real decision: members=%d transfers=%d", len(got.Members), len(got.Transfers))
	}
	if got.Members[0].TransferAfter != 2 || got.Members[1].TransferAfter != 1 {
		t.Fatalf("log row lost classification policy: %+v", got.Members)
	}
	if strings.Contains(string(raw), "shadow-test-secret") {
		t.Fatalf("shadow log leaked the resolved secret value")
	}
}

// TestShadowCutoverBounded pins clamping, shrinking with an old anchor, and the
// overdue marker at the exit.
func TestShadowCutoverBounded(t *testing.T) {
	now := time.Date(2026, 12, 23, 7, 0, 0, 0, time.UTC).UnixMilli()
	if got, want := ShadowCutoverExitMS(0, now, 48*time.Hour), now+HardMaxShadowWindow.Milliseconds(); got != want {
		t.Fatalf("oversized max exit = %d, want clamped %d", got, want)
	}
	first := now - time.Hour.Milliseconds()
	if got, want := ShadowCutoverExitMS(first, now, DefaultShadowMax), first+DefaultShadowMax.Milliseconds(); got != want {
		t.Fatalf("anchored exit = %d, want %d", got, want)
	}
	if ShadowOverdue(first, now, DefaultShadowMax) {
		t.Fatalf("1h-old run must not be overdue")
	}
	late := first + DefaultShadowMax.Milliseconds()
	if !ShadowOverdue(first, late, DefaultShadowMax) {
		t.Fatalf("run at exit must be overdue")
	}
	if err := AppendShadowDecisionLog(filepath.Join(t.TempDir(), "x.jsonl"), ShadowDecision{
		GeneratedAtMS: now, CutoverExitAtMS: now + HardMaxShadowWindow.Milliseconds() + 1,
	}); err == nil {
		t.Fatalf("append must refuse an exit beyond 24h")
	}
}

// TestShadowDecisionLogAppend verifies the JSONL log stays intact under
// concurrent appends and produces a bounded number of real rows.
func TestShadowDecisionLogAppend(t *testing.T) {
	now := time.Date(2026, 12, 23, 6, 20, 0, 0, time.UTC)
	cfg := shadowTestConfig()
	st := shadowState(now)
	logPath := filepath.Join(t.TempDir(), "nested", "shadow.jsonl")

	const writers, each = 4, 3
	var wg sync.WaitGroup
	errs := make(chan error, writers)
	for i := 0; i < writers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for j := 0; j < each; j++ {
				d := BuildShadowDecision(cfg, st, TaskNormal, now, shadowLookup)
				if err := AppendShadowDecisionLog(logPath, d); err != nil {
					errs <- err
					return
				}
			}
		}()
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatal(err)
	}

	raw, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSpace(string(raw)), "\n")
	if len(lines) < 12 || len(lines) > 25 {
		t.Fatalf("shadow exit rows = %d, want 12-25", len(lines))
	}
	for i, line := range lines {
		var got ShadowDecision
		if err := json.Unmarshal([]byte(line), &got); err != nil {
			t.Fatalf("line %d is not valid JSON: %v: %q", i, err, line)
		}
		if !got.Shadow || got.Applied || got.Chain[0] != TempModelID {
			t.Fatalf("line %d lost shadow invariants: %+v", i, got)
		}
	}
}

// TestShadowLogLifecycleEdges covers empty, half-written and permission-denied
// log files: a partial trailing row must be isolated, an empty log is a fresh
// anchor, and an unwritable path must surface an error instead of silently
// dropping the decision.
func TestShadowLogLifecycleEdges(t *testing.T) {
	now := time.Date(2026, 12, 23, 6, 30, 0, 0, time.UTC)
	d := BuildShadowDecision(shadowTestConfig(), shadowState(now), TaskNormal, now, shadowLookup)

	t.Run("empty_log", func(t *testing.T) {
		path := filepath.Join(t.TempDir(), "empty.jsonl")
		if err := os.WriteFile(path, nil, 0o600); err != nil {
			t.Fatal(err)
		}
		if first := ReadShadowStartMS(path); first != 0 {
			t.Fatalf("empty log anchor = %d, want 0", first)
		}
		if err := AppendShadowDecisionLog(path, d); err != nil {
			t.Fatal(err)
		}
		raw, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		if lines := strings.Split(strings.TrimSpace(string(raw)), "\n"); len(lines) != 1 {
			t.Fatalf("empty log rows = %d, want 1", len(lines))
		}
	})

	t.Run("half_written_trailing_line", func(t *testing.T) {
		path := filepath.Join(t.TempDir(), "partial.jsonl")
		if err := os.WriteFile(path, []byte(`{"generated_at_ms":123`), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := AppendShadowDecisionLog(path, d); err != nil {
			t.Fatal(err)
		}
		raw, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		lines := strings.Split(strings.TrimSpace(string(raw)), "\n")
		if len(lines) != 2 {
			t.Fatalf("partial log rows = %d, want 2 (partial isolated + new): %q", len(lines), raw)
		}
		var got ShadowDecision
		if err := json.Unmarshal([]byte(lines[1]), &got); err != nil {
			t.Fatalf("appended row merged into partial line: %v: %q", err, lines[1])
		}
		if !got.Shadow || got.Applied || len(got.Members) != 3 {
			t.Fatalf("appended row lost invariants: %+v", got)
		}
	})

	t.Run("permission_denied", func(t *testing.T) {
		if os.Geteuid() == 0 {
			t.Skip("root bypasses directory permissions")
		}
		dir := t.TempDir()
		if err := os.Chmod(dir, 0o500); err != nil {
			t.Fatal(err)
		}
		defer os.Chmod(dir, 0o700)
		if err := AppendShadowDecisionLog(filepath.Join(dir, "denied.jsonl"), d); err == nil {
			t.Fatalf("append into read-only dir must fail")
		}
	})
}
