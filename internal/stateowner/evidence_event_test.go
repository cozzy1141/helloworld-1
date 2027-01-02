//go:build unix

package stateowner

// evidence-events-table S4 wiring: dash writes evidence only through the
// typed /v1/evidence-event endpoint on the single-writer owner socket.

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/stickland1101/bridge/internal/bridgedb"
)

func TestOwnerEvidenceEventEndpoint(t *testing.T) {
	dir := testOwnerSocketDir(t)
	if err := os.Chmod(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	c, _ := startOwner(t, filepath.Join(dir, "owner.sock"), filepath.Join(dir, "state.db"))
	ctx := context.Background()

	ev := bridgedb.EvidenceEvent{
		RowID: "dash-login:test", Keyword: bridgedb.EvidenceKeywordWritten + ":dash_login_ok",
		Value: "ok", Component: "dash", Revision: "rev-1", TS: time.Now().UnixMilli(),
		Flag: &bridgedb.FlagAudit{FlagName: "BRIDGE_DASH_PASSWORD", NewValue: "on"},
	}
	inserted, err := c.RecordEvidenceEvent(ctx, ev)
	if err != nil || !inserted {
		t.Fatalf("RecordEvidenceEvent=%v,%v want true,nil", inserted, err)
	}
	inserted, err = c.RecordEvidenceEvent(ctx, ev)
	if err != nil || inserted {
		t.Fatalf("duplicate RecordEvidenceEvent=%v,%v want false,nil", inserted, err)
	}
	items, err := c.ListEvidenceEvents(ctx, 10)
	if err != nil || len(items) == 0 {
		t.Fatalf("ListEvidenceEvents=%v,%v", items, err)
	}
	found := false
	for _, it := range items {
		if it.RowID == "dash-login:test" && it.Component == "dash" {
			found = true
		}
	}
	if !found {
		t.Fatalf("evidence row not listed: %+v", items)
	}
	bad := ev
	bad.RowID, bad.Revision = "bad-row", ""
	if _, err := c.RecordEvidenceEvent(ctx, bad); err == nil {
		t.Fatal("empty revision must be rejected by owner endpoint")
	}
	if _, err := c.ListEvidenceEvents(ctx, 201); err == nil {
		t.Fatal("limit >200 must be rejected")
	}
}
