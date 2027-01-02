package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"log"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/stickland1101/bridge/internal/credbroker"
	"github.com/stickland1101/bridge/internal/memtune"
)

// dash-broker-memory-opt red tests (S1 happy / S3 error / S4 wiring /
// S7 lifecycle production path). then_hash=
// 815092cf8726859039d8b031dbc7406be042818ba8c57cb3a84c92eb4919914c

func TestMemOptRedS1S4BrokerDefaultsAndStartupLog(t *testing.T) {
	d := brokerMemDefaults()
	if d.MemoryLimit != "64MiB" || d.GCPercent != 50 {
		t.Fatalf("brokerMemDefaults = %+v, want {64MiB 50}", d)
	}

	old := applyMemtune
	defer func() { applyMemtune = old }()
	var got memtune.Defaults
	applyMemtune = func(d memtune.Defaults) memtune.Result {
		got = d
		return memtune.Result{MemoryLimit: 64 << 20, GCPercent: 50}
	}
	var buf bytes.Buffer
	oldOut := log.Writer()
	log.SetOutput(&buf)
	defer log.SetOutput(oldOut)

	r := applyBrokerMemtune()
	if got.MemoryLimit != "64MiB" || got.GCPercent != 50 {
		t.Fatalf("applyBrokerMemtune passed %+v, want {64MiB 50}", got)
	}
	if r.MemoryLimit != 64<<20 || r.GCPercent != 50 {
		t.Fatalf("applyBrokerMemtune result = %+v", r)
	}
	out := buf.String()
	for _, want := range []string{"memtune_applied", "memory_snapshot", "gomemlimit_bytes=", "gogc_percent="} {
		if !strings.Contains(out, want) {
			t.Fatalf("broker startup log missing %q: %q", want, out)
		}
	}
}

type redMemOptSink struct {
	ids []string
	err error
}

func (s *redMemOptSink) WriteCapability(c credbroker.Capability) error {
	if s.err != nil {
		return s.err
	}
	s.ids = append(s.ids, c.ID)
	return nil
}

func redMemOptCapRecord(token string, issued, expires, maxExpires time.Time, status string) credbroker.Capability {
	sum := sha256.Sum256([]byte(token))
	h := hex.EncodeToString(sum[:])
	return credbroker.Capability{
		ID: h[:12], TokenSHA256: h, Trace: "trace-" + h[:6], Repo: "acme/demo",
		Grants:       []credbroker.Grant{{Entry: "git/test", Ops: []string{credbroker.OpFetch}}},
		IssuedAt:     issued,
		ExpiresAt:    expires,
		MaxExpiresAt: maxExpires,
		Status:       status,
		Audience:     "lane",
	}
}

func redMemOptWriteStore(t *testing.T, caps []credbroker.Capability) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "capabilities.json")
	raw, err := json.Marshal(map[string]any{"version": 1, "capabilities": caps})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

// S1/S4: startup sync-then-prune order pushes every cap to the audit sink,
// prunes only the expired record beyond grace, keeps the valid cap usable and
// logs caps_pruned with a count matching actual deletions.
func TestMemOptRedS1S4SyncThenPruneOrderAndLog(t *testing.T) {
	now := time.Now().UTC()
	old := redMemOptCapRecord("old-token", now.Add(-30*24*time.Hour),
		now.Add(time.Hour), now.Add(time.Hour), credbroker.StatusActive)
	liveExpiry := now.Add(10 * 365 * 24 * time.Hour)
	live := redMemOptCapRecord("live-token", now.Add(-time.Hour),
		liveExpiry, liveExpiry, credbroker.StatusActive)
	store, err := credbroker.OpenStore(redMemOptWriteStore(t, []credbroker.Capability{old, live}))
	if err != nil {
		t.Fatal(err)
	}
	sink := &redMemOptSink{}
	store.SetCapabilitySink(sink)
	// Advance the store clock so the old record is past MaxExpiresAt+grace at
	// prune time while still future-dated at OpenStore time.
	store.SetClock(func() time.Time { return now.Add(30 * 24 * time.Hour) })

	var buf bytes.Buffer
	oldOut := log.Writer()
	log.SetOutput(&buf)
	defer log.SetOutput(oldOut)

	n, err := syncThenPruneCaps(store)
	if err != nil {
		t.Fatalf("syncThenPruneCaps: %v", err)
	}
	if n != 1 {
		t.Fatalf("pruned = %d, want 1", n)
	}
	seen := map[string]bool{}
	for _, id := range sink.ids {
		seen[id] = true
	}
	if !seen[old.ID] || !seen[live.ID] {
		t.Fatalf("sink must see every cap before prune (audit zero-gap), saw %v", sink.ids)
	}
	rest := store.List()
	if len(rest) != 1 || rest[0].ID != live.ID {
		t.Fatalf("after prune List = %+v, want only live cap", rest)
	}
	if _, d := store.AuthorizeOp("live-token", "git/test", "acme/demo", credbroker.OpFetch); d != nil {
		t.Fatalf("live cap must stay usable after prune: %+v", d)
	}
	if !strings.Contains(buf.String(), "caps_pruned=1") {
		t.Fatalf("startup log missing caps_pruned=1: %q", buf.String())
	}
}

// S3 error: a sink write failure keeps the candidate record (no audit gap)
// and reports an error instead of silently pruning.
func TestMemOptRedS3SyncThenPruneSinkFailureKeepsCaps(t *testing.T) {
	now := time.Now().UTC()
	old := redMemOptCapRecord("old-token", now.Add(-30*24*time.Hour),
		now.Add(time.Hour), now.Add(time.Hour), credbroker.StatusActive)
	store, err := credbroker.OpenStore(redMemOptWriteStore(t, []credbroker.Capability{old}))
	if err != nil {
		t.Fatal(err)
	}
	store.SetCapabilitySink(&redMemOptSink{err: errors.New("db down")})
	store.SetClock(func() time.Time { return now.Add(30 * 24 * time.Hour) })

	n, err := syncThenPruneCaps(store)
	if err == nil {
		t.Fatal("sink failure must surface as error, not silent prune")
	}
	if n != 0 || len(store.List()) != 1 {
		t.Fatalf("sink failure pruned=%d rest=%d, want 0/1 (no silent audit loss)",
			n, len(store.List()))
	}
}

// S4 wiring: production broker main applies memtune, opens the store (with
// OpenStore filtering on the production path), syncs+prunes caps, and mounts
// the admin handler carrying /metrics.
func TestMemOptRedS4BrokerMainWiringOrder(t *testing.T) {
	src, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	s := string(src)
	applyAt := strings.Index(s, "applyBrokerMemtune()")
	openAt := strings.Index(s, "credbroker.OpenStore(")
	syncAt := strings.Index(s, "syncThenPruneCaps(store)")
	adminAt := strings.Index(s, "AdminHandler()")
	if applyAt < 0 || openAt < 0 || syncAt < 0 || adminAt < 0 {
		t.Fatalf("broker main wiring missing: applyAt=%d openAt=%d syncAt=%d adminAt=%d",
			applyAt, openAt, syncAt, adminAt)
	}
	if !(applyAt < openAt && openAt < syncAt) {
		t.Fatalf("broker main wiring order: applyAt=%d openAt=%d syncAt=%d",
			applyAt, openAt, syncAt)
	}
	if strings.Contains(s, "不预设 GOMEMLIMIT/GOGC 自设帽") {
		t.Fatal("broker main.go stale no-cap comment must be rewritten")
	}
}
