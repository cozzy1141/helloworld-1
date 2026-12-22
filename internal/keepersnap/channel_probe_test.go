package keepersnap

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/stickland1101/bridge/internal/bridgedb"
)

func TestCollectChannelProbeShadowView(t *testing.T) {
	root := t.TempDir()
	memPath := filepath.Join(root, "meminfo")
	writeTestFile(t, memPath, []byte("MemTotal: 4096000 kB\nMemAvailable: 1572864 kB\n"), 0o600)
	state := filepath.Join(root, "state")
	if err := os.MkdirAll(state, 0o700); err != nil {
		t.Fatal(err)
	}
	now := time.Unix(1700000500, 0)
	dbPath := filepath.Join(root, "bridge.db")
	store, err := bridgedb.Open(context.Background(), bridgedb.Options{Path: dbPath, Role: "test", NoRegister: true})
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	err = store.RecordChannelProbeTick(context.Background(), bridgedb.ChannelProbeTick{
		TickID:       "tick-shadow-1",
		StartedAtMS:  now.Add(-20 * time.Second).UnixMilli(),
		FinishedAtMS: now.Add(-10 * time.Second).UnixMilli(),
		Mode:         "shadow",
		Results: []bridgedb.ChannelProbeResult{
			{Channel: "subq", State: "open", Classification: "auth_disabled", ConsecutiveFailures: 1},
			{Channel: "openrouter", State: "closed", Classification: "ok", ObservedPass: true, Quota: 1},
		},
	})
	if err != nil {
		_ = store.Close()
		t.Fatalf("record tick: %v", err)
	}
	if err := store.Close(); err != nil {
		t.Fatalf("close db: %v", err)
	}

	cfg := Config{
		DiskPath:        root,
		MeminfoPath:     memPath,
		StateDir:        state,
		TranscriptsPath: filepath.Join(root, "transcripts"),
		InboxPath:       filepath.Join(root, "inbox"),
		BridgeDBPath:    dbPath,
		Now:             func() time.Time { return now },
	}
	snap := Collect(cfg)
	if snap.ChannelProbe.Status != bridgedb.ChannelProbeStatusOK {
		t.Fatalf("channel_probe status = %+v", snap.ChannelProbe)
	}
	if snap.ChannelProbe.TickID != "tick-shadow-1" || snap.ChannelProbe.Open != 1 || snap.ChannelProbe.OK != 1 {
		t.Fatalf("channel_probe summary = %+v", snap.ChannelProbe)
	}
	if len(snap.ChannelProbe.Channels) != 2 || snap.ChannelProbe.Channels[0].Channel != "openrouter" || snap.ChannelProbe.Channels[1].Channel != "subq" {
		t.Fatalf("channel_probe channels = %+v", snap.ChannelProbe.Channels)
	}

	// Missing DB is explicit no_data, never a synthesized healthy/zero view.
	snap = Collect(Config{
		DiskPath:        root,
		MeminfoPath:     memPath,
		StateDir:        state,
		TranscriptsPath: filepath.Join(root, "transcripts"),
		InboxPath:       filepath.Join(root, "inbox"),
		BridgeDBPath:    filepath.Join(root, "missing.db"),
		Now:             func() time.Time { return now },
	})
	if snap.ChannelProbe.Status != bridgedb.ChannelProbeStatusNoData {
		t.Fatalf("missing db channel_probe = %+v, want no_data", snap.ChannelProbe)
	}
}
