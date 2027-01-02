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
