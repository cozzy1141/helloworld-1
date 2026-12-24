package tempkeygate

import (
	"testing"
	"time"

	"github.com/stickland1101/bridge/internal/channelhealth"
)

func TestDesignDefaults(t *testing.T) {
	p := DefaultPolicy()
	if p.TTL != 72*time.Hour {
		t.Fatalf("TTL=%v want 72h", p.TTL)
	}
	if p.QuotaFailureLimit != 1 || p.AuthFailureLimit != 1 {
		t.Fatalf("401/402 must isolate at 1: %+v", p)
	}
	if p.RateFailureLimit != 2 {
		t.Fatalf("429/503 transfer at 2: %+v", p)
	}
}

func TestQuota402IsolatesAtOneAndRate429AtTwo(t *testing.T) {
	now := time.UnixMilli(1_700_000_000_000)
	q := Evaluate(Entry{Name: "a", State: StatePooled, QuotaExhausted: true, ConsecutiveFailures: 1, CreatedAtMS: now.UnixMilli()}, DefaultPolicy(), now)
	if q.Action != ActionIsolate || q.Reason != ReasonQuotaExhausted {
		t.Fatalf("402x1: %+v", q)
	}
	r1 := Evaluate(Entry{Name: "a", State: StatePooled, Classification: channelhealth.ClassRateLimited, ConsecutiveFailures: 1, CreatedAtMS: now.UnixMilli()}, DefaultPolicy(), now)
	if r1.Action != ActionHold {
		t.Fatalf("429x1 must hold: %+v", r1)
	}
	r2 := Evaluate(Entry{Name: "a", State: StatePooled, Classification: channelhealth.ClassUpstreamDown, ConsecutiveFailures: 2, CreatedAtMS: now.UnixMilli()}, DefaultPolicy(), now)
	if r2.Action != ActionIsolate || r2.Reason != ReasonRateLimited {
		t.Fatalf("503x2: %+v", r2)
	}
}

func TestIsolationGraceByReason(t *testing.T) {
	now := time.UnixMilli(1_700_000_000_000)
	auth := Entry{Name: "a", State: StateIsolated, IsolateReason: ReasonAuthDisabled, IsolatedAtMS: now.Add(-23 * time.Hour).UnixMilli()}
	if d := Evaluate(auth, DefaultPolicy(), now); d.Action != ActionHold {
		t.Fatalf("auth isolated 23h must hold: %+v", d)
	}
	auth.IsolatedAtMS = now.Add(-25 * time.Hour).UnixMilli()
	if d := Evaluate(auth, DefaultPolicy(), now); d.Action != ActionRemove {
		t.Fatalf("auth isolated 25h must remove: %+v", d)
	}
	qual := Entry{Name: "b", State: StateIsolated, IsolateReason: ReasonQualityIsolated, IsolatedAtMS: now.Add(-47 * time.Hour).UnixMilli()}
	if d := Evaluate(qual, DefaultPolicy(), now); d.Action != ActionHold {
		t.Fatalf("quality isolated 47h must hold: %+v", d)
	}
	qual.IsolatedAtMS = now.Add(-49 * time.Hour).UnixMilli()
	if d := Evaluate(qual, DefaultPolicy(), now); d.Action != ActionRemove {
		t.Fatalf("quality isolated 49h must remove: %+v", d)
	}
}

func TestUnlimitedExpirySentinel(t *testing.T) {
	now := time.UnixMilli(1_700_000_000_000)
	e := Entry{Name: "a", State: StatePooled, ExpiresAtMS: -1, CreatedAtMS: now.Add(-1000 * time.Hour).UnixMilli()}
	if d := Evaluate(e, DefaultPolicy(), now); d.Action != ActionHold {
		t.Fatalf("unlimited must not TTL-remove: %+v", d)
	}
}

func TestTransferChainAndTempModelAlias(t *testing.T) {
	now := time.UnixMilli(1_700_000_000_000)
	entries := []Entry{
		{Name: "second", Provider: "temp-key-second", Model: "m2", State: StatePooled, CreatedAtMS: now.UnixMilli() + 1000},
		{Name: "first", Provider: "temp-key-first", Model: "m1", State: StatePooled, CreatedAtMS: now.UnixMilli()},
		{Name: "dead", Provider: "temp-key-dead", Model: "m3", State: StateIsolated, CreatedAtMS: now.UnixMilli() - 1000},
	}
	chain := TransferChain(entries, now)
	if len(chain) != 2 || chain[0] != "first" || chain[1] != "second" {
		t.Fatalf("chain=%v", chain)
	}
	if alias := TempModelAlias(entries, now); alias != "temp-key-first/m1" {
		t.Fatalf("alias=%q", alias)
	}
	next, ok := NextMember(entries, "first", now)
	if !ok || next.Name != "second" {
		t.Fatalf("next=%+v ok=%v", next, ok)
	}
	if _, ok := NextMember(entries, "second", now); ok {
		t.Fatal("no member after second")
	}
}
