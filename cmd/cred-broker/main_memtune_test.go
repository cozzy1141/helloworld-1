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

// dash-broker-memory-opt ①② S1/S3/S4: broker 入口默认 64MiB/GOGC=50；
// caps prune 必须在 SyncCapabilities 之后（审计投影零缺口），
// 持久日志埋 memtune_applied / caps_pruned / memory_snapshot。

func TestBrokerMemDefaults(t *testing.T) {
	d := brokerMemDefaults()
	if d.MemoryLimit != "64MiB" || d.GCPercent != 50 {
		t.Fatalf("brokerMemDefaults = %+v, want {64MiB 50}", d)
	}
}

func TestApplyBrokerMemtuneWiringAndLog(t *testing.T) {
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

type recordingSink struct {
	ids []string
	err error
}

func (s *recordingSink) WriteCapability(c credbroker.Capability) error {
	if s.err != nil {
		return s.err
	}
	s.ids = append(s.ids, c.ID)
	return nil
}

func capRecord(token string, issued, expires, maxExpires time.Time, status string) credbroker.Capability {
	sum := sha256.Sum256([]byte(token))
	h := hex.EncodeToString(sum[:])
	return credbroker.Capability{
		ID: h[:12], TokenSHA256: h, Trace: "trace-" + h[:6], Repo: "cozzy1141/helloworld-1",
		Grants:       []credbroker.Grant{{Entry: "github", Ops: []string{credbroker.OpFetch}}},
		IssuedAt:     issued,
		ExpiresAt:    expires,
		MaxExpiresAt: maxExpires,
		Status:       status,
		Audience:     "lane",
	}
}

func openStoreWithCaps(t *testing.T, now time.Time, caps []credbroker.Capability) *credbroker.Store {
	t.Helper()
	path := filepath.Join(t.TempDir(), "capabilities.json")
	raw, err := json.Marshal(map[string]any{"version": 1, "capabilities": caps})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	store, err := credbroker.OpenStore(path)
	if err != nil {
		t.Fatal(err)
	}
	store.SetClock(func() time.Time { return now })
	return store
}

// S4 顺序：先 sync 全量（含将删记录）再 prune，投影不缺行；
// S1：过期超宽限被删、有效 cap 保留，日志命中 caps_pruned 计数。
func TestSyncThenPruneCapsOrderAndLog(t *testing.T) {
	now := time.Date(2027, 1, 2, 16, 0, 0, 0, time.UTC)
	old := capRecord("old-token", now.Add(-30*24*time.Hour), now.Add(-29*24*time.Hour),
		now.Add(-22*24*time.Hour), credbroker.StatusActive)
	live := capRecord("live-token", now.Add(-time.Hour), now.Add(time.Hour),
		now.Add(7*time.Hour), credbroker.StatusActive)
	store := openStoreWithCaps(t, now, []credbroker.Capability{old, live})
	sink := &recordingSink{}
	store.SetCapabilitySink(sink)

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
	if !strings.Contains(buf.String(), "caps_pruned=1") {
		t.Fatalf("startup log missing caps_pruned=1: %q", buf.String())
	}
}

// S3 error：sink 写失败时不静默删未 sync 记录（零审计缺口裁决）。
func TestSyncThenPruneCapsSinkFailureKeepsCaps(t *testing.T) {
	now := time.Date(2027, 1, 2, 16, 0, 0, 0, time.UTC)
	old := capRecord("old-token", now.Add(-30*24*time.Hour), now.Add(-29*24*time.Hour),
		now.Add(-22*24*time.Hour), credbroker.StatusActive)
	store := openStoreWithCaps(t, now, []credbroker.Capability{old})
	store.SetCapabilitySink(&recordingSink{err: errors.New("db down")})

	n, err := syncThenPruneCaps(store)
	if err == nil {
		t.Fatal("sink failure must surface as error, not silent prune")
	}
	if n != 0 || len(store.List()) != 1 {
		t.Fatalf("sink failure pruned=%d rest=%d, want 0/1 (no silent audit loss)", n, len(store.List()))
	}
}

// S4 wiring 静态面：broker main 先 applyBrokerMemtune、后 syncThenPruneCaps，
// 旧「不预设自设帽」注释已改口径。
func TestBrokerMainWiringOrder(t *testing.T) {
	src, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	s := string(src)
	applyAt := strings.Index(s, "applyBrokerMemtune()")
	syncAt := strings.Index(s, "syncThenPruneCaps(store)")
	if applyAt < 0 || syncAt < 0 || applyAt > syncAt {
		t.Fatalf("broker main wiring order: applyAt=%d syncPruneAt=%d", applyAt, syncAt)
	}
	if strings.Contains(s, "不预设 GOMEMLIMIT/GOGC 自设帽") {
		t.Fatal("broker main.go stale no-cap comment must be rewritten")
	}
}
