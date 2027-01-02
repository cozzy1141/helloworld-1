package deployagent

// gate_events persistent surface (pipeline B): pipeline_stage events
// from pipelinedeploy.Decide land in an append-only JSONL file, the
// file-form gate_events compatible with db-hub keeper_gate_events
// (event_id idempotent, append-only, one writer = this agent).
// Missing file is the neutral no-pipeline state (S8), never Error.

import (
	"bufio"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/stickland1101/bridge/internal/pipelinedeploy"
)

const (
	EventNoop            = "pipeline_noop"
	EventUnknown         = "pipeline_unknown"
	EventTrunkMismatch   = "pipeline_trunk_mismatch"
	EventRejected        = "pipeline_rejected"
	EventUnsupported     = "pipeline_unsupported"
	EventFailed          = "pipeline_failed"
	gateEventKind        = "pipeline_stage"
	defaultGateEventFile = "gate_events.jsonl"
)

// GateEvent is one pipeline_stage transition on the persistent
// surface: stage/transition/verdict/keyword plus the digest and
// trunk it belongs to (dual trunks never cross-attribute).
type GateEvent struct {
	EventID    string `json:"event_id"`
	Kind       string `json:"kind"`
	Stage      string `json:"stage"`
	Transition string `json:"transition"`
	Verdict    string `json:"verdict"`
	Keyword    string `json:"keyword,omitempty"`
	Digest     string `json:"digest,omitempty"`
	Trunk      string `json:"trunk,omitempty"`
	TicketID   string `json:"ticket_id,omitempty"`
	RowID      string `json:"row_id,omitempty"`
	SHA        string `json:"sha,omitempty"`
	TS         string `json:"ts"`
}

// gateEventsPath resolves the configured path, defaulting next to
// the receipts so the evidence surface exists even unconfigured.
func (a *Agent) gateEventsPath() string {
	if a.GateEventsPath != "" {
		return a.GateEventsPath
	}
	return filepath.Join(a.ReceiptDir, defaultGateEventFile)
}

// ReadGateEvents reads the append-only gate_events file. A missing
// file is neutral empty (S8); a malformed line is an error so a
// corrupt evidence surface never silently reads as no events.
func ReadGateEvents(path string) ([]GateEvent, error) {
	f, err := os.Open(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	defer f.Close()
	var evs []GateEvent
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 0, 64*1024), 1<<20)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" {
			continue
		}
		var e GateEvent
		if err := json.Unmarshal([]byte(line), &e); err != nil {
			return nil, fmt.Errorf("gate_events %s: %w", path, err)
		}
		evs = append(evs, e)
	}
	return evs, sc.Err()
}

// gateEventID is deterministic per ticket+transition so re-polling
// the same claim never duplicates an event (idempotent append).
func gateEventID(t ClaimTicket, e pipelinedeploy.StageEvent) string {
	sum := sha256.Sum256([]byte(strings.Join([]string{
		t.Trunk, t.TicketID, t.RowID, t.SHA, t.Digest,
		e.Stage, e.Transition, e.Verdict, e.Keyword,
	}, "|")))
	return hex.EncodeToString(sum[:])
}

// appendGateEvents appends Decide stage events for one ticket,
// skipping event_ids already present. Returns the ids now on the
// surface for this ticket (new or pre-existing).
func (a *Agent) appendGateEvents(t ClaimTicket,
	events []pipelinedeploy.StageEvent) ([]string, error) {
	path := a.gateEventsPath()
	existing, err := ReadGateEvents(path)
	if err != nil {
		return nil, err
	}
	seen := map[string]bool{}
	for _, e := range existing {
		seen[e.EventID] = true
	}
	var ids []string
	var lines []string
	for _, se := range events {
		id := gateEventID(t, se)
		ids = append(ids, id)
		if seen[id] {
			continue
		}
		seen[id] = true
		line, err := json.Marshal(GateEvent{
			EventID: id, Kind: gateEventKind,
			Stage: se.Stage, Transition: se.Transition,
			Verdict: se.Verdict, Keyword: se.Keyword,
			Digest: t.Digest, Trunk: t.Trunk,
			TicketID: t.TicketID, RowID: t.RowID, SHA: t.SHA,
			TS: a.now().UTC().Format("2006-01-02T15:04:05Z"),
		})
		if err != nil {
			return ids, err
		}
		lines = append(lines, string(line))
	}
	if len(lines) == 0 {
		return ids, nil
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return ids, err
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		return ids, err
	}
	defer f.Close()
	for _, line := range lines {
		if _, err := f.WriteString(line + "\n"); err != nil {
			return ids, err
		}
	}
	return ids, f.Sync()
}

// stageEvent builds a caller-side pipeline_stage event for paths
// Decide does not judge (reject/unsupported/trunk/pull failure).
func stageEvent(transition, verdict, keyword string) pipelinedeploy.StageEvent {
	return pipelinedeploy.StageEvent{
		Stage: "deploy", Transition: transition,
		Verdict: verdict, Keyword: keyword,
	}
}
