package dash

// deploy-badge 红测 (change_kind=deploy+ui, 必需 集成/验收/回归+快照)。
// S6 behavior 概览徽标文本含 deploy-badge + digest 短码 + canary + 回执 status,
//   页面文本含 deploy-badge 标记与 deploy_badge 数据键 (snapshot 断言)。
// S8 presentation state/receipts 文件缺失或损坏 -> 中性空态, 禁 Error。
// S7 lifecycle 数据源 = BRIDGE_DEPLOY_STATE_FILE 指向的 deploy-agent
//   state.json, receipts 取同目录 receipts/receipts.jsonl 最近一行。

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func deployBadgeOf(t *testing.T) map[string]any {
	t.Helper()
	c := New(loadRouter(t, ""), Config{})
	snap := c.Snapshot()
	if snap.Overview == nil {
		t.Fatal("snapshot overview nil")
	}
	data, err := json.Marshal(snap.Overview)
	if err != nil {
		t.Fatal(err)
	}
	var ov map[string]any
	if err := json.Unmarshal(data, &ov); err != nil {
		t.Fatal(err)
	}
	badge, ok := ov["deploy_badge"].(map[string]any)
	if !ok {
		t.Fatalf("overview.deploy_badge missing in %s", data)
	}
	return badge
}

func TestDeployBadgeFromStateAndReceipts(t *testing.T) {
	dir := t.TempDir()
	digest := "sha256:" + strings.Repeat("a", 64)
	state := `{"components":{"dash":{"digest":"` + digest +
		`","container":"bridge-dash"}},"last_event":"pipeline_deploy_ok","last_ticket_id":"t-9"}`
	if err := os.WriteFile(filepath.Join(dir, "state.json"), []byte(state), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(dir, "receipts"), 0o755); err != nil {
		t.Fatal(err)
	}
	receipts := `{"event":"pipeline_rollback","status":"rolled_back","digest":"sha256:` +
		strings.Repeat("b", 64) + `"}` + "\n" +
		`{"event":"pipeline_deploy_ok","status":"deployed","ticket_id":"t-9","digest":"` +
		digest + `","canary":{"healthz":true,"dash":true,"true_row":true}}` + "\n"
	if err := os.WriteFile(filepath.Join(dir, "receipts", "receipts.jsonl"),
		[]byte(receipts), 0o644); err != nil {
		t.Fatal(err)
	}
	t.Setenv("BRIDGE_DEPLOY_STATE_FILE", filepath.Join(dir, "state.json"))
	badge := deployBadgeOf(t)
	text, _ := badge["text"].(string)
	for _, want := range []string{"deploy-badge", "sha256:aaaaaaaaaaaa",
		"canary", "healthz=ok", "deployed"} {
		if !strings.Contains(text, want) {
			t.Fatalf("badge text %q missing %q (badge=%v)", text, want, badge)
		}
	}
	if badge["status"] != "deployed" {
		t.Fatalf("badge status=%v", badge["status"])
	}
	for _, want := range []string{"deploy-badge", "deploy_badge"} {
		if !strings.Contains(Page, want) {
			t.Fatalf("page text missing %q marker", want)
		}
	}
}

func TestDeployBadgeMissingFileNeutral(t *testing.T) {
	t.Setenv("BRIDGE_DEPLOY_STATE_FILE",
		filepath.Join(t.TempDir(), "nope", "state.json"))
	badge := deployBadgeOf(t)
	text, _ := badge["text"].(string)
	if !strings.Contains(text, "deploy-badge") ||
		!strings.Contains(text, "暂无部署记录") {
		t.Fatalf("missing-file badge text=%q want neutral empty state", text)
	}
	if strings.Contains(text, "Error") {
		t.Fatalf("S8: missing file must not render Error: %q", text)
	}
}

func TestDeployBadgeCorruptFileNeutral(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "state.json"),
		[]byte("{not json"), 0o644); err != nil {
		t.Fatal(err)
	}
	t.Setenv("BRIDGE_DEPLOY_STATE_FILE", filepath.Join(dir, "state.json"))
	badge := deployBadgeOf(t)
	text, _ := badge["text"].(string)
	if !strings.Contains(text, "deploy-badge") || strings.Contains(text, "Error") {
		t.Fatalf("corrupt-file badge text=%q want neutral, no Error", text)
	}
}

// 蓝步补强: 路径三形态 + 仅 receipts + canary FAIL 文案。
func TestDeployBadgePathVariants(t *testing.T) {
	dir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(dir, "receipts"), 0o755); err != nil {
		t.Fatal(err)
	}
	digest := "sha256:" + strings.Repeat("c", 64)
	receipt := `{"event":"pipeline_rollback","status":"rolled_back","digest":"` +
		digest + `","canary":{"healthz":false,"dash":true,"true_row":true,"extra":false}}` + "\n"
	if err := os.WriteFile(filepath.Join(dir, "receipts", "receipts.jsonl"),
		[]byte(receipt), 0o644); err != nil {
		t.Fatal(err)
	}
	for _, configured := range []string{
		filepath.Join(dir, "state.json"),
		filepath.Join(dir, "receipts", "receipts.jsonl"),
		dir,
	} {
		badge := readDeployBadge(configured)
		if !badge.Present || badge.Status != "rolled_back" ||
			!strings.Contains(badge.Text, "healthz=FAIL") ||
			!strings.Contains(badge.Text, "extra=FAIL") ||
			!strings.Contains(badge.Text, "sha256:cccccccccccc") {
			t.Fatalf("configured=%s badge=%+v", configured, badge)
		}
	}
	if badge := readDeployBadge(filepath.Join(dir, "missing")); badge.Present ||
		strings.Contains(badge.Text, "Error") {
		t.Fatalf("missing dir badge=%+v", badge)
	}
}

// mutation 补强: 精确字段/路径断言。
func TestDeployBadgeExactFields(t *testing.T) {
	dir := t.TempDir()
	digest := "sha256:" + strings.Repeat("d", 64)
	state := `{"components":{"relay":{"digest":"sha256:` + strings.Repeat("e", 64) +
		`"},"dash":{"digest":"` + digest + `"}},` +
		`"updated_at":"2027-01-02T10:00:00Z","last_event":"pipeline_deploy_ok"}`
	if err := os.WriteFile(filepath.Join(dir, "state.json"), []byte(state), 0o644); err != nil {
		t.Fatal(err)
	}
	badge := readDeployBadge(filepath.Join(dir, "state.json"))
	if !badge.Present || badge.Digest != digest ||
		badge.DigestShort != "sha256:dddddddddddd" ||
		badge.Event != "pipeline_deploy_ok" ||
		badge.UpdatedAt != "2027-01-02T10:00:00Z" || badge.Status != "" ||
		badge.Text != "deploy-badge · sha256:dddddddddddd" {
		t.Fatalf("state-only badge=%+v", badge)
	}
	// 无 dash 组件时取排序首个; 短 digest 不截断。
	state2 := `{"components":{"bbb":{"digest":"sha256:bbb"},"aaa":{"digest":"sha256:aaa"}}}`
	if err := os.WriteFile(filepath.Join(dir, "state.json"), []byte(state2), 0o644); err != nil {
		t.Fatal(err)
	}
	badge = readDeployBadge(filepath.Join(dir, "state.json"))
	if badge.Digest != "sha256:aaa" || badge.DigestShort != "sha256:aaa" {
		t.Fatalf("first-component badge=%+v", badge)
	}
	for _, tc := range []struct{ in, state, receipts string }{
		{"", defaultDeployStateFile,
			"/home/collin/.local/state/bridge/deploy-agent/receipts/receipts.jsonl"},
		{"/x/state.json", "/x/state.json", "/x/receipts/receipts.jsonl"},
		{"/x/receipts/receipts.jsonl", "/x/state.json", "/x/receipts/receipts.jsonl"},
		{"/x", "/x/state.json", "/x/receipts/receipts.jsonl"},
	} {
		st, rc := deployBadgePaths(tc.in)
		if st != tc.state || rc != tc.receipts {
			t.Fatalf("paths(%q)=%q,%q want %q,%q", tc.in, st, rc, tc.state, tc.receipts)
		}
	}
}

func TestDeployBadgeReceiptTailExact(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "receipts.jsonl")
	content := "\n{corrupt\n" +
		`{"status":"deployed","digest":"sha256:old"}` + "\n\n" +
		`{"status":"rolled_back","event":"pipeline_rollback","ts":"2027-01-02T11:00:00Z"}` + "\n" +
		`{"nostatus":true}` + "\n"
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
	rc, ok := lastReceiptLine(path)
	if !ok || rc.Status != "rolled_back" || rc.Event != "pipeline_rollback" ||
		rc.TS != "2027-01-02T11:00:00Z" {
		t.Fatalf("last receipt=%+v ok=%v", rc, ok)
	}
	if _, ok := lastReceiptLine(filepath.Join(dir, "missing.jsonl")); ok {
		t.Fatal("missing receipts must be not-ok")
	}
	t.Setenv("BRIDGE_DEPLOY_STATE_FILE", filepath.Join(dir, "missing", "state.json"))
	if badge := deployBadgeForConfig(""); badge.Present ||
		badge.Text != "deploy-badge 暂无部署记录" {
		t.Fatalf("env-config badge=%+v", badge)
	}
	if got := deployCanaryText(map[string]bool{}); got != "" {
		t.Fatalf("empty canary=%q", got)
	}
	if got := deployCanaryText(map[string]bool{"dash": true}); got != "dash=ok" {
		t.Fatalf("partial canary=%q", got)
	}
}

func TestDeployBadgeBoundaryCases(t *testing.T) {
	dir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(dir, "receipts"), 0o755); err != nil {
		t.Fatal(err)
	}
	// status-only receipt: present, no digest part in text.
	if err := os.WriteFile(filepath.Join(dir, "receipts", "receipts.jsonl"),
		[]byte(`{"status":"deployed"}`+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	badge := readDeployBadge(filepath.Join(dir, "state.json"))
	if !badge.Present || badge.Digest != "" ||
		badge.Text != "deploy-badge · status deployed" {
		t.Fatalf("status-only badge=%+v", badge)
	}
	// state digest wins over receipt digest; empty receipt event/ts
	// do not override state event/updated_at.
	state := `{"components":{"dash":{"digest":"sha256:123456789012"}},` +
		`"updated_at":"2027-01-02T10:00:00Z","last_event":"pipeline_deploy_ok"}`
	if err := os.WriteFile(filepath.Join(dir, "state.json"), []byte(state), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "receipts", "receipts.jsonl"),
		[]byte(`{"status":"deployed","digest":"sha256:otherother12"}`+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	badge = readDeployBadge(filepath.Join(dir, "state.json"))
	if badge.Digest != "sha256:123456789012" ||
		badge.DigestShort != "sha256:123456789012" ||
		badge.Event != "pipeline_deploy_ok" ||
		badge.UpdatedAt != "2027-01-02T10:00:00Z" {
		t.Fatalf("state-wins badge=%+v", badge)
	}
	// 20-char digest truncates to 19.
	state = `{"components":{"dash":{"digest":"sha256:1234567890123"}}}`
	if err := os.WriteFile(filepath.Join(dir, "state.json"), []byte(state), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(dir, "receipts", "receipts.jsonl")); err != nil {
		t.Fatal(err)
	}
	badge = readDeployBadge(filepath.Join(dir, "state.json"))
	if badge.DigestShort != "sha256:123456789012" {
		t.Fatalf("truncate badge=%+v", badge)
	}
	// explicit config beats env; whitespace config falls back to env.
	t.Setenv("BRIDGE_DEPLOY_STATE_FILE", filepath.Join(dir, "missing", "state.json"))
	if badge := deployBadgeForConfig(filepath.Join(dir, "state.json")); !badge.Present {
		t.Fatalf("explicit config must win: %+v", badge)
	}
	if badge := deployBadgeForConfig("  "); badge.Present {
		t.Fatalf("whitespace config must use env: %+v", badge)
	}
	if st, _ := deployBadgePaths("  /x/state.json  "); st != "/x/state.json" {
		t.Fatalf("trimmed path=%q", st)
	}
	// large receipts file: tail seek still finds last receipt.
	big := filepath.Join(dir, "big.jsonl")
	var sb strings.Builder
	for sb.Len() < 80<<10 {
		sb.WriteString(`{"status":"deployed","digest":"sha256:padpadpadpad"}` + "\n")
	}
	sb.WriteString(`{"status":"rolled_back"}` + "\n")
	if err := os.WriteFile(big, []byte(sb.String()), 0o644); err != nil {
		t.Fatal(err)
	}
	if rc, ok := lastReceiptLine(big); !ok || rc.Status != "rolled_back" {
		t.Fatalf("big receipts tail=%+v ok=%v", rc, ok)
	}
}
