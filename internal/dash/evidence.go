package dash

// Evidence events (evidence-events-table): dash real actions (login, Actions
// account add/update/delete/dispatch) append probe-visible evidence rows.
// Write path order: injected recorder (tests) > stateowner typed endpoint
// /v1/evidence-event when BridgeDBSocket is configured (single writer, dash
// opens no SQLite writer) > the dash process's existing shared bridgedb
// writer handle when EvidenceDBPath is set (production today has no
// stateowner container; an exclusive owner would fence the existing direct
// writers, so dash reuses its own writer class instead of adding a second
// writer process). Evidence failure never blocks the action and never
// fabricates a row: it is logged and the probe stays UNKNOWN.

import (
	"context"
	"fmt"
	"log"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/stickland1101/bridge/internal/bridgedb"
	"github.com/stickland1101/bridge/internal/stateowner"
)

func (c *Collector) evidenceConfigured() bool {
	return c.cfg.EvidenceRecorder != nil ||
		strings.TrimSpace(c.cfg.BridgeDBSocket) != "" ||
		strings.TrimSpace(c.cfg.EvidenceDBPath) != ""
}

func (c *Collector) evidenceRevision() string {
	if v := strings.TrimSpace(c.cfg.Version); v != "" {
		return v
	}
	return "dash"
}

// recordEvidence appends one evidence row best-effort. Keyword is the
// specific action keyword; the registered true-row keyword is prefixed here
// so every written row is probe-visible under evidence_event_written.
func (c *Collector) recordEvidence(rowID, keyword, value string, flag *bridgedb.FlagAudit) {
	if c == nil || !c.evidenceConfigured() {
		return
	}
	if len(value) > 512 {
		value = value[:512]
	}
	ev := bridgedb.EvidenceEvent{
		RowID:     rowID,
		Keyword:   bridgedb.EvidenceKeywordWritten + ":" + keyword,
		Value:     value,
		Component: "dash",
		Revision:  c.evidenceRevision(),
		TS:        time.Now().UnixMilli(),
		Flag:      flag,
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	var err error
	switch {
	case c.cfg.EvidenceRecorder != nil:
		_, err = c.cfg.EvidenceRecorder(ctx, ev)
	case strings.TrimSpace(c.cfg.BridgeDBSocket) != "":
		_, err = stateowner.NewClient(c.cfg.BridgeDBSocket).RecordEvidenceEvent(ctx, ev)
	default:
		if st := c.evidenceStore(); st != nil {
			_, err = st.AppendEvidenceEvent(ctx, ev)
		} else {
			err = fmt.Errorf("evidence db unavailable")
		}
	}
	if err != nil {
		log.Printf("evidence_event_write_failed keyword=%s err=%v", keyword, err)
	}
}

// evidenceStore lazily opens the shared bridgedb writer handle (same writer
// class as the existing dash telemetry/cred writers). Open failure degrades
// to no evidence, never to a second path.
func (c *Collector) evidenceStore() *bridgedb.Store {
	c.evidenceDBOnce.Do(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		st, err := bridgedb.Open(ctx, bridgedb.Options{
			Path: c.cfg.EvidenceDBPath, Role: "dash",
			Source: bridgedb.SourceBridge, Version: c.cfg.Version,
		})
		if err != nil {
			log.Printf("evidence_event_db_open_failed err=%v", err)
			return
		}
		c.evidenceDB = st
	})
	return c.evidenceDB
}

// recordStartupEvidence is the dash enable/wiring entrance: wiring rows for
// the evidence path itself and the Actions section, plus the password-gate
// enable flag audit (state only, never the password). Dedupe by revision in
// bridgedb makes same-revision restarts no-ops.
func (c *Collector) recordStartupEvidence() {
	// Startup self-report is gated on explicit evidence configuration
	// (recorder or EvidenceDBPath, which cmd/dash defaults on when the DB
	// is enabled), not on BridgeDBSocket alone: a passive observer dash
	// configured with the relay socket must stay write-free. Login/Actions
	// evidence still uses the socket endpoint when configured.
	if c.cfg.EvidenceRecorder == nil && strings.TrimSpace(c.cfg.EvidenceDBPath) == "" {
		return
	}
	c.recordEvidence("wiring:dash", "wiring", "wired component=dash", nil)
	if c.actionsEnabled() {
		c.recordEvidence("wiring:dash_actions", "wiring", "wired component=dash_actions", nil)
	}
	if c.dashPassword() != "" {
		c.recordEvidence("enable:dash:BRIDGE_DASH_PASSWORD", "enable",
			"BRIDGE_DASH_PASSWORD=on",
			&bridgedb.FlagAudit{FlagName: "BRIDGE_DASH_PASSWORD", NewValue: "on"})
	}
}

// recordActionsEvidence dual-writes an Actions audit point as evidence.
// Reason text is the existing audit reason (repo/dispatch id/verdict/error);
// token values never pass through audit reasons.
func (c *Collector) recordActionsEvidence(action, target string, ok bool, reason string) {
	keyword := strings.ReplaceAll(action, ".", "_")
	rowID := "actions:" + action + ":" + target + ":" +
		strconv.FormatInt(time.Now().UnixMilli(), 10)
	c.recordEvidence(rowID, keyword,
		fmt.Sprintf("ok=%v target=%s reason=%s", ok, target, reason), nil)
}

// handleEvidenceEvents is the S6/S8 presentation surface: hit state carries
// the badge text plus keyword/component/revision/ts per row; no evidence is
// a neutral empty state (暂无证据), never Error-red and never a fake hit.
// Only a real read failure is an error.
func (c *Collector) handleEvidenceEvents(w http.ResponseWriter, r *http.Request) {
	limit := 20
	if raw := r.URL.Query().Get("limit"); raw != "" {
		if n, err := strconv.Atoi(raw); err == nil && n >= 1 && n <= 200 {
			limit = n
		}
	}
	var items []bridgedb.EvidenceEvent
	var err error
	ctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
	defer cancel()
	switch {
	case c.cfg.EvidenceLister != nil:
		items, err = c.cfg.EvidenceLister(ctx, limit)
	case strings.TrimSpace(c.cfg.BridgeDBSocket) != "":
		items, err = stateowner.NewClient(c.cfg.BridgeDBSocket).ListEvidenceEvents(ctx, limit)
	case strings.TrimSpace(c.cfg.EvidenceDBPath) != "":
		if _, statErr := os.Stat(c.cfg.EvidenceDBPath); statErr != nil {
			items = nil // no DB yet: UNKNOWN/empty, not an error
		} else if st := c.evidenceStore(); st != nil {
			items, err = st.ListEvidenceEvents(ctx, limit)
		} else {
			err = fmt.Errorf("evidence db unavailable")
		}
	}
	if err != nil {
		writeJSONStatus(w, http.StatusServiceUnavailable, map[string]any{
			"ok": false, "error": "证据读取失败: " + err.Error(),
			"status_text": "证据故障", "evidence": []bridgedb.EvidenceEvent{},
		})
		return
	}
	if items == nil {
		items = []bridgedb.EvidenceEvent{}
	}
	status := "暂无证据"
	if len(items) > 0 {
		status = fmt.Sprintf("证据命中 %d 条", len(items))
	}
	writeJSON(w, map[string]any{
		"ok": true, "status_text": status, "evidence": items,
	})
}
