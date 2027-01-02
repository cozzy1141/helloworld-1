package deployagent

// pipeline-push-merge-deploy 子任务B 红测 (change_kind=deploy, 必需
// 集成/验收/回归, 免 mutation/property; test-writing 已读).
// then_hash=40ede58744214a6a3dde7c0ed03020db7b4c373dea8d5b6d3be858ba10b432a2
// S1 全链零人工 pipeline_stage 逐段落 gate_events + pipeline_deploy_ok
// S2 同 digest no-op pipeline_noop + event_id 幂等 (队列/latest 上游段不判)
// S3 canary 失败回滚 pipeline_rollback + 同轮后续 claim 停链
// S4 wiring claim 轮询 caller 真命中 pipelinedeploy.Decide
// S5 regression 既有 deployagent 行为不破 (既有套件同跑)
// S6 behavior dash 徽标本切片无 UI = UNKNOWN 不假绿 (无测)
// S7 lifecycle gate_events 注册/移除/恢复 + pull 失败停链
// S8 presentation 无 claim/无 gate 文件中性空态; 双 trunk 不串扰

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/stickland1101/bridge/internal/pipelinedeploy"
)

func gatePath(a *Agent) string {
	return filepath.Join(filepath.Dir(a.StatePath), "gate_events.jsonl")
}

func readGate(t *testing.T, a *Agent) []GateEvent {
	t.Helper()
	evs, err := ReadGateEvents(gatePath(a))
	if err != nil {
		t.Fatalf("ReadGateEvents: %v", err)
	}
	return evs
}

func keywords(evs []GateEvent) []string {
	var out []string
	for _, e := range evs {
		if e.Keyword != "" {
			out = append(out, e.Keyword)
		}
	}
	return out
}

// S1+S4: happy 部署经 Decide 判定, pipeline_stage 逐段落持久面.
func TestGateEventsDeployViaDecide(t *testing.T) {
	r := &fakeRunner{exists: map[string]bool{"bridge-dash": true}}
	a, _ := newAgent(t, &fakeSource{claims: []ClaimTicket{ticket("dash")}}, r, okFetch)
	a.GateEventsPath = gatePath(a)
	seedState(t, a, "dash", digestPrev)
	receipts, err := a.RunOnce(context.Background())
	if err != nil || len(receipts) != 1 {
		t.Fatalf("receipts=%v err=%v", receipts, err)
	}
	rc := receipts[0]
	if rc.Decision != string(pipelinedeploy.ActionDeploy) ||
		rc.Event != EventDeployOK || rc.Status != "deployed" {
		t.Fatalf("receipt=%+v", rc)
	}
	evs := readGate(t, a)
	if len(evs) != 3 {
		t.Fatalf("gate events=%+v", evs)
	}
	want := [][3]string{
		{"deploy", "pull_digest", "pass"},
		{"canary", "three_checks", "pass"},
		{"deploy", "done", "pass"},
	}
	ids := map[string]bool{}
	for i, e := range evs {
		if e.Kind != "pipeline_stage" || e.Stage != want[i][0] ||
			e.Transition != want[i][1] || e.Verdict != want[i][2] {
			t.Fatalf("event[%d]=%+v", i, e)
		}
		if e.Digest != digestNew ||
			e.Trunk != "cozzy1141/helloworld-1@feature-bridge" ||
			e.TicketID != "ticket-1" || e.EventID == "" || ids[e.EventID] {
			t.Fatalf("event[%d] fields=%+v", i, e)
		}
		ids[e.EventID] = true
	}
	if got := keywords(evs); len(got) != 1 || got[0] != "pipeline_deploy_ok" {
		t.Fatalf("keywords=%v", got)
	}
	if len(rc.GateEventIDs) != 3 {
		t.Fatalf("receipt gate ids=%v", rc.GateEventIDs)
	}
}

// S2: 同 digest noop 经 Decide, pipeline_noop 落面, 重跑 event_id 幂等.
func TestGateEventsNoopIdempotent(t *testing.T) {
	r := &fakeRunner{exists: map[string]bool{"bridge-dash": true}}
	src := &fakeSource{claims: []ClaimTicket{ticket("dash")}}
	a, _ := newAgent(t, src, r, okFetch)
	a.GateEventsPath = gatePath(a)
	seedState(t, a, "dash", digestNew)
	for i := 0; i < 2; i++ {
		receipts, err := a.RunOnce(context.Background())
		if err != nil || len(receipts) != 1 {
			t.Fatalf("run %d receipts=%v err=%v", i, receipts, err)
		}
		rc := receipts[0]
		// S5: 既有 noop receipt 语义不破.
		if rc.Decision != string(pipelinedeploy.ActionNoop) ||
			rc.Event != EventDeployOK || rc.Status != "noop" || !rc.Noop {
			t.Fatalf("run %d receipt=%+v", i, rc)
		}
	}
	if len(r.calls) != 0 {
		t.Fatalf("noop touched docker: %s", r.joined())
	}
	evs := readGate(t, a)
	if len(evs) != 1 || evs[0].Keyword != EventNoop ||
		evs[0].Transition != "noop" || evs[0].Verdict != "pass" {
		t.Fatalf("gate events=%+v", evs)
	}
}

// S3: canary 失败 Decide=rollback, pipeline_rollback 落面, 后续 claim 停链.
func TestGateEventsRollbackStopsChain(t *testing.T) {
	r := &fakeRunner{exists: map[string]bool{"bridge-dash": true, "bridge-relay": true}}
	first := ticket("dash")
	second := ticket("relay")
	second.TicketID = "ticket-2"
	src := &fakeSource{claims: []ClaimTicket{first, second}}
	fetch := func(context.Context, string) (int, string, error) { return 500, "", nil }
	a, _ := newAgent(t, src, r, fetch)
	a.GateEventsPath = gatePath(a)
	seedState(t, a, "dash", digestPrev)
	receipts, err := a.RunOnce(context.Background())
	if err != nil || len(receipts) != 1 {
		t.Fatalf("chain must stop after rollback: receipts=%v err=%v", receipts, err)
	}
	rc := receipts[0]
	if rc.Decision != string(pipelinedeploy.ActionRollback) ||
		rc.Event != EventRollback || rc.Status != "rolled_back" {
		t.Fatalf("receipt=%+v", rc)
	}
	if len(src.acked) != 1 || src.acked[0] != "ticket-1" {
		t.Fatalf("second claim must stay queued unacked: %v", src.acked)
	}
	if strings.Contains(r.joined(), "bridge-relay") {
		t.Fatalf("second claim deployed despite stop-chain:\n%s", r.joined())
	}
	evs := readGate(t, a)
	got := keywords(evs)
	if len(got) != 1 || got[0] != "pipeline_rollback" {
		t.Fatalf("keywords=%v events=%+v", got, evs)
	}
	for _, e := range evs {
		if e.TicketID != "ticket-1" {
			t.Fatalf("event from stopped claim leaked: %+v", e)
		}
	}
}

// S8/双 trunk: expected trunk 不符拒绝, 零 docker, 事件带票面 trunk.
func TestGateEventsTrunkMismatchRejected(t *testing.T) {
	r := &fakeRunner{exists: map[string]bool{"bridge-dash": true}}
	tk := ticket("dash")
	tk.Trunk = "cozzy1141/helloworld-1@feature-newapi"
	a, _ := newAgent(t, &fakeSource{claims: []ClaimTicket{tk}}, r, okFetch)
	a.GateEventsPath = gatePath(a)
	a.ExpectedTrunk = "cozzy1141/helloworld-1@feature-bridge"
	seedState(t, a, "dash", digestPrev)
	receipts, err := a.RunOnce(context.Background())
	if err != nil || len(receipts) != 1 || receipts[0].Status != "rejected" {
		t.Fatalf("receipts=%v err=%v", receipts, err)
	}
	if len(r.calls) != 0 {
		t.Fatalf("trunk mismatch touched docker: %s", r.joined())
	}
	evs := readGate(t, a)
	if len(evs) != 1 || evs[0].Keyword != "pipeline_trunk_mismatch" ||
		evs[0].Verdict != "fail" ||
		evs[0].Trunk != "cozzy1141/helloworld-1@feature-newapi" {
		t.Fatalf("gate events=%+v", evs)
	}
}

// S7+S8: 无 gate 文件中性空态; 移除后下轮重建; config 注册路径/trunk.
func TestGateEventsLifecycleAndConfig(t *testing.T) {
	dir := t.TempDir()
	evs, err := ReadGateEvents(filepath.Join(dir, "gate_events.jsonl"))
	if err != nil || len(evs) != 0 {
		t.Fatalf("missing gate file must be neutral: evs=%v err=%v", evs, err)
	}
	r := &fakeRunner{exists: map[string]bool{"bridge-dash": true}}
	a, _ := newAgent(t, &fakeSource{claims: []ClaimTicket{ticket("dash")}}, r, okFetch)
	a.GateEventsPath = gatePath(a)
	seedState(t, a, "dash", digestNew)
	if _, err := a.RunOnce(context.Background()); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(gatePath(a)); err != nil {
		t.Fatal(err)
	}
	if _, err := a.RunOnce(context.Background()); err != nil {
		t.Fatal(err)
	}
	if evs := readGate(t, a); len(evs) != 1 || evs[0].Keyword != EventNoop {
		t.Fatalf("gate file not recreated after removal: %+v", evs)
	}
	cfg := ConfigFromEnv(func(k string) string {
		switch k {
		case "DEPLOY_AGENT_GATE_EVENTS":
			return "/tmp/gate_events.jsonl"
		case "DEPLOY_AGENT_TRUNK":
			return "cozzy1141/helloworld-1@feature-bridge"
		}
		return ""
	})
	if cfg.GateEventsPath != "/tmp/gate_events.jsonl" ||
		cfg.ExpectedTrunk != "cozzy1141/helloworld-1@feature-bridge" {
		t.Fatalf("cfg=%+v", cfg)
	}
	agent := cfg.NewAgent()
	if agent.GateEventsPath != cfg.GateEventsPath ||
		agent.ExpectedTrunk != cfg.ExpectedTrunk {
		t.Fatalf("agent not wired from config: %+v", agent)
	}
	def := ConfigFromEnv(func(string) string { return "" })
	if !strings.HasSuffix(def.GateEventsPath, "gate_events.jsonl") {
		t.Fatalf("default gate path=%q", def.GateEventsPath)
	}
}

// S7: digest 源 pull 失败停链留事件, 不假 deploy_ok.
func TestGateEventsPullFailureStopsChain(t *testing.T) {
	r := &fakeRunner{exists: map[string]bool{"bridge-dash": true}, failOn: "docker pull"}
	a, _ := newAgent(t, &fakeSource{claims: []ClaimTicket{ticket("dash")}}, r, okFetch)
	a.GateEventsPath = gatePath(a)
	seedState(t, a, "dash", digestPrev)
	receipts, err := a.RunOnce(context.Background())
	if err != nil || len(receipts) != 1 || receipts[0].Status != "failed" {
		t.Fatalf("receipts=%v err=%v", receipts, err)
	}
	evs := readGate(t, a)
	if len(evs) == 0 {
		t.Fatal("pull failure left no gate event")
	}
	for _, e := range evs {
		if e.Keyword == "pipeline_deploy_ok" || e.Verdict == "pass" {
			t.Fatalf("pull failure faked pass: %+v", e)
		}
	}
}
