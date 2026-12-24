package sched

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// 归档 .jsonl.gz 是已结算转录：DB 行仍 in_progress 时应可收口，不得 skipped_missing。
func TestCloseZombieSessionsArchivedGzTranscript(t *testing.T) {
	root := t.TempDir()
	old := zombieTestNow.Add(-36 * time.Hour)
	dir := filepath.Join(root, zombieAgentRegistryID("custom:pi-remote"))
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	p := filepath.Join(dir, "ext-5699.jsonl.gz")
	if err := os.WriteFile(p, []byte("gz-fixture"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(p, old, old); err != nil {
		t.Fatal(err)
	}
	api := &fakeZombieAPI{convs: []CodegConversationSummary{zombieSummary(5699, "ext-5699", old)}}
	rep, err := CloseZombieSessions(context.Background(), zombieBaseConfig(api, root))
	if err != nil {
		t.Fatal(err)
	}
	if rep.Closed != 1 || len(api.updates) != 1 {
		t.Fatalf("gz-only zombie not closed: rep=%+v updates=%+v", rep, api.updates)
	}
	if !strings.HasSuffix(rep.Actions[0].TranscriptPath, ".jsonl.gz") {
		t.Fatalf("transcript path = %q", rep.Actions[0].TranscriptPath)
	}
}

// 采样窗内 updated_at 推进 = DB 侧仍有活动，禁止收口（活 session 保护）。
func TestCloseZombieSessionsSkipsUpdatedAtAdvancedDuringWindow(t *testing.T) {
	root := t.TempDir()
	old := zombieTestNow.Add(-36 * time.Hour)
	writeZombieTranscript(t, root, "custom:pi-remote", "ext-adv", old, "{}\n")
	api := &fakeZombieAPI{convs: []CodegConversationSummary{zombieSummary(7001, "ext-adv", old)}}
	cfg := zombieBaseConfig(api, root)
	cfg.Sleep = func(time.Duration) { api.convs[0].UpdatedAt = zombieTestNow }
	rep, err := CloseZombieSessions(context.Background(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	if rep.Closed != 0 || len(api.updates) != 0 {
		t.Fatalf("advanced updated_at must not close: rep=%+v updates=%+v", rep, api.updates)
	}
	if len(rep.Actions) != 1 || rep.Actions[0].Result != "skipped_changed" {
		t.Fatalf("actions = %+v", rep.Actions)
	}
}

// 收口计划机读：dry-run 给 successor next_step，增长给 keep。
func TestCloseZombieSessionsPlanNextStep(t *testing.T) {
	root := t.TempDir()
	old := zombieTestNow.Add(-36 * time.Hour)
	writeZombieTranscript(t, root, "custom:pi-remote", "ext-plan", old, "{}\n")
	growPath := writeZombieTranscript(t, root, "custom:pi-remote", "ext-grow", old, "{}\n")
	api := &fakeZombieAPI{convs: []CodegConversationSummary{
		zombieSummary(7002, "ext-plan", old),
		zombieSummary(7003, "ext-grow", old),
	}}
	cfg := zombieBaseConfig(api, root)
	cfg.DryRun = true
	cfg.Sleep = func(time.Duration) {
		f, _ := os.OpenFile(growPath, os.O_APPEND|os.O_WRONLY, 0o600)
		if f != nil {
			_, _ = f.WriteString("{}\n")
			_ = f.Close()
			_ = os.Chtimes(growPath, old, old)
		}
	}
	rep, err := CloseZombieSessions(context.Background(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	byID := map[int64]ZombieCloseAction{}
	for _, a := range rep.Actions {
		byID[a.ConversationID] = a
	}
	if !strings.Contains(byID[7002].NextStep, "successor") {
		t.Fatalf("dry-run next_step = %q", byID[7002].NextStep)
	}
	if byID[7003].Result != "skipped_growing" || !strings.Contains(byID[7003].NextStep, "keep") {
		t.Fatalf("growing action = %+v", byID[7003])
	}
}

type zombieRecheckGrowAPI struct {
	*fakeZombieAPI
	path  string
	calls int
}

func (a *zombieRecheckGrowAPI) ListAllConversations(ctx context.Context, status string) ([]CodegConversationSummary, error) {
	a.calls++
	if a.calls == 2 {
		f, _ := os.OpenFile(a.path, os.O_APPEND|os.O_WRONLY, 0o600)
		if f != nil {
			_, _ = f.WriteString("{}\n")
			_ = f.Close()
		}
	}
	return a.fakeZombieAPI.ListAllConversations(ctx, status)
}

// 复核 API 期间转录增长（TOCTOU）禁止收口。
func TestCloseZombieSessionsSkipsGrowthDuringRecheck(t *testing.T) {
	root := t.TempDir()
	old := zombieTestNow.Add(-36 * time.Hour)
	path := writeZombieTranscript(t, root, "custom:pi-remote", "ext-toctou", old, "{}\n")
	base := &fakeZombieAPI{convs: []CodegConversationSummary{zombieSummary(7004, "ext-toctou", old)}}
	api := &zombieRecheckGrowAPI{fakeZombieAPI: base, path: path}
	rep, err := CloseZombieSessions(context.Background(), zombieBaseConfig(api, root))
	if err != nil {
		t.Fatal(err)
	}
	if rep.Closed != 0 || len(base.updates) != 0 || rep.SkippedGrowing != 1 {
		t.Fatalf("growth during recheck must not close: rep=%+v updates=%+v", rep, base.updates)
	}
}

// 注册目录旧 gz + 其他目录新明文：明文优先，不得用旧归档遮蔽活转录。
func TestCloseZombieSessionsPlainBeatsArchivedGz(t *testing.T) {
	root := t.TempDir()
	old := zombieTestNow.Add(-36 * time.Hour)
	dir := filepath.Join(root, zombieAgentRegistryID("custom:pi-remote"))
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	gz := filepath.Join(dir, "ext-mix.jsonl.gz")
	if err := os.WriteFile(gz, []byte("old-gz"), 0o600); err != nil {
		t.Fatal(err)
	}
	_ = os.Chtimes(gz, old, old)
	other := filepath.Join(root, "pi-remote")
	if err := os.MkdirAll(other, 0o755); err != nil {
		t.Fatal(err)
	}
	plain := filepath.Join(other, "ext-mix.jsonl")
	if err := os.WriteFile(plain, []byte("{}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	_ = os.Chtimes(plain, zombieTestNow, zombieTestNow)
	api := &fakeZombieAPI{convs: []CodegConversationSummary{zombieSummary(7005, "ext-mix", old)}}
	rep, err := CloseZombieSessions(context.Background(), zombieBaseConfig(api, root))
	if err != nil {
		t.Fatal(err)
	}
	if rep.Closed != 0 || len(api.updates) != 0 {
		t.Fatalf("plain live transcript must win over archived gz: rep=%+v", rep)
	}
}
