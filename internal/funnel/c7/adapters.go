package c7

import (
	"context"
	"errors"
)

// Session and funnel integration adapters over the C7 guard.
// Rule for both: producers write evidence; only an independent
// verifier's signed PASS moves an item to done. A session settlement
// is never done. (Port of funnel128 14/c7-state-guard/adapters.py.)

// PlaceholderSig is the placeholder shape; the real verifier key
// lives outside the DB.
const PlaceholderSig = "sig-00000000000000000000000000000000"

type SessionAdapter struct{ G *Guard }

func (s SessionAdapter) Register(ctx context.Context, sessionID, title,
	owner, executor, priority, flagName string) (string, error) {
	return s.G.CreateItem(ctx, Item{
		ID: sessionID, Kind: "session_task", Profile: "delivery",
		Layer: "task", Title: title, Owner: owner, Executor: executor,
		Priority: priority, FlagName: flagName})
}

func (s SessionAdapter) Started(ctx context.Context, sessionID, actor string) error {
	return s.G.Transition(ctx, sessionID, "running", actor, TransitionFields{})
}

// Settled maps session end_turn/settlement to awaiting_merge at most;
// tests/smoke are evidence payloads, not verdicts.
func (s SessionAdapter) Settled(ctx context.Context, sessionID, actor,
	headSHA, tests, smoke string) error {
	verdict := func(ok string) string {
		if ok != "" {
			return "PASS"
		}
		return "FAIL"
	}
	if _, err := s.G.AddEvidence(ctx, Evidence{
		ItemID: sessionID, Kind: "test", Source: "session-transcript",
		Actor: actor, ActorRole: "executor", Verdict: verdict(tests),
		Level: "L1", SHA: headSHA,
		Payload: map[string]any{"tests": tests}}); err != nil {
		return err
	}
	if _, err := s.G.AddEvidence(ctx, Evidence{
		ItemID: sessionID, Kind: "smoke", Source: "session-transcript",
		Actor: actor, ActorRole: "executor", Verdict: verdict(smoke),
		Level: "L1", SHA: headSHA,
		Payload: map[string]any{"smoke": smoke}}); err != nil {
		return err
	}
	return s.G.Transition(ctx, sessionID, "awaiting_merge", actor,
		TransitionFields{HeadSHA: Ptr(headSHA)})
}

func (s SessionAdapter) Blocked(ctx context.Context, sessionID, actor,
	owner, deadline, reason string) error {
	if _, err := s.G.AddEvidence(ctx, Evidence{
		ItemID: sessionID, Kind: "blocker", Source: "session",
		Actor: actor, ActorRole: "executor",
		Payload: map[string]any{"reason": reason}}); err != nil {
		return err
	}
	return s.G.Transition(ctx, sessionID, "blocked", actor,
		TransitionFields{Owner: Ptr(owner), Deadline: Ptr(deadline),
			BlockerReason: Ptr(reason)})
}

type FunnelAdapter struct{ G *Guard }

var stageState = map[string]string{
	"registered": "ready", "working": "running",
	"awaiting_merge": "awaiting_merge", "merged": "merged",
	"built": "built", "deployed": "deployed",
	"enabled": "enabled", "true_row": "done",
}

func (f FunnelAdapter) RegisterRow(ctx context.Context, rowID, title,
	owner, executor, layer, priority, flagName, profile string) (string, error) {
	if layer == "" {
		layer = "task"
	}
	if profile == "" {
		profile = "delivery"
	}
	return f.G.CreateItem(ctx, Item{
		ID: rowID, Kind: "funnel_row", Profile: profile, Layer: layer,
		Title: title, Owner: owner, Executor: executor,
		Priority: priority, FlagName: flagName})
}

// Advance: the stage move and its evidence are inseparable; a stage
// with no evidence is refused before touching the DB.
func (f FunnelAdapter) Advance(ctx context.Context, rowID, stage, actor string,
	ev *Evidence) error {
	if ev == nil {
		return errors.New("stage advance requires evidence")
	}
	to, ok := stageState[stage]
	if !ok {
		return errors.New("unknown stage: " + stage)
	}
	ev.ItemID = rowID
	eid, err := f.G.AddEvidence(ctx, *ev)
	if err != nil {
		return err
	}
	var fields TransitionFields
	if ev.SHA != "" {
		fields.HeadSHA = Ptr(ev.SHA)
	}
	if ev.Digest != "" {
		fields.Digest = Ptr(ev.Digest)
	}
	if stage == "true_row" {
		fields.VerdictEvidenceID = Ptr(eid)
	}
	return f.G.Transition(ctx, rowID, to, actor, fields)
}

type ProbeResult struct {
	Verdict    string // OK | UNKNOWN
	Reason     string
	ObservedAt string
	Counts     []StageCount // nil when UNKNOWN, never zero-filled
	FakeDone   *int64
}

// Probe exports the funnel projection; missing source => UNKNOWN.
func (f FunnelAdapter) Probe(ctx context.Context, sourceFresh bool) (*ProbeResult, error) {
	if !sourceFresh {
		return &ProbeResult{Verdict: "UNKNOWN", Reason: "source stale",
			ObservedAt: f.G.now()}, nil
	}
	m, err := f.G.Metrics(ctx)
	if err != nil {
		return nil, err
	}
	return &ProbeResult{Verdict: "OK", ObservedAt: f.G.now(),
		Counts: m.StageCounts, FakeDone: &m.FakeDone}, nil
}
