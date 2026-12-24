package main

// 6246 部署窗终局分型：排队预算在 cred 面仍不可用时耗尽，终局必须带
// deploy-window 分型 + inbox requeue 标记，供 successor 补派消费；普通
// 耗尽 / hold 后恢复再耗尽 / ctx 取消不得误标。黑盒：只走
// runQueuedDispatch 终局，断言上游帧、任务终局、decision、inbox 四处。

import (
	"bytes"
	"context"
	"encoding/json"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/stickland1101/bridge/internal/preflight"
)

type credDeployWindowFixture struct {
	r         *acpRunner
	out       *bytes.Buffer
	tasksFile string
	state     string
	lane      string
	sid       string
}

func newCredDeployWindowFixture(t *testing.T, lane string) *credDeployWindowFixture {
	t.Helper()
	t.Setenv("BRIDGE_DISPATCH_WAIT", "700ms")
	t.Setenv("BRIDGE_DISPATCH_RECHECK", "20ms")
	t.Setenv("HOME", t.TempDir())
	state := t.TempDir()
	t.Setenv("BRIDGE_STATE_DIR", state)
	t.Setenv("BRIDGE_LANE_ID", lane)
	r, tasksFile := testRunner(t, nil)
	r.ctx = context.Background()
	r.logf = func(string, ...any) {}
	r.credDispatch = nil
	r.dh = newDeferredHandshake()
	sid := r.dh.assignSession()
	r.dh.notePrompt(json.RawMessage("7"))
	r.dispatchExternalID = sid
	out := &bytes.Buffer{}
	r.rawOutWriter = out
	r.admitFn = func(preflight.Options) []preflight.Target { return nil }
	return &credDeployWindowFixture{r: r, out: out, tasksFile: tasksFile, state: state, lane: lane, sid: sid}
}

// assertQueueTerminal 断言四处 error_code 一致 + stop_reason/recoverable，
// 并返回 inbox 事件（恰一条）。
func (fx *credDeployWindowFixture) assertQueueTerminal(t *testing.T, code int, wantCode string) map[string]any {
	t.Helper()
	if code == 0 {
		t.Fatalf("排队耗尽必须非 0 退出")
	}
	// 上游帧 data。
	var frameData map[string]any
	for _, line := range strings.Split(strings.TrimSpace(fx.out.String()), "\n") {
		var frame struct {
			Error *struct {
				Data map[string]any `json:"data"`
			} `json:"error"`
		}
		if json.Unmarshal([]byte(line), &frame) == nil && frame.Error != nil && frame.Error.Data != nil {
			frameData = frame.Error.Data
		}
	}
	if frameData == nil {
		t.Fatalf("上游应有带 data 的错误帧: %s", fx.out.String())
	}
	if frameData["error_code"] != wantCode || frameData["stop_reason"] != wantCode+"_blocked" ||
		frameData["recoverable"] != false {
		t.Fatalf("上游帧终局字段不对: %+v want code=%s", frameData, wantCode)
	}
	// 任务终局。
	recs := readTaskPhases(t, fx.tasksFile)
	last := recs[len(recs)-1]
	if last["phase"] != "end" || last["error_code"] != wantCode {
		t.Fatalf("任务终局 error_code 应为 %s: %+v", wantCode, last)
	}
	// decision。
	rawDecision, err := os.ReadFile(filepath.Join(filepath.Dir(fx.tasksFile), "dispatch-decision.log"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(rawDecision), "stage=spawn outcome=fail error_code="+wantCode) {
		t.Fatalf("decision 应带 error_code=%s: %s", wantCode, rawDecision)
	}
	// inbox 恰一条 + 身份匹配。
	matches, err := filepath.Glob(filepath.Join(fx.state, "lane-inbox", fx.lane, "*-blocked-*.json"))
	if err != nil || len(matches) != 1 {
		t.Fatalf("应写入恰好一条 inbox blocked: matches=%v err=%v", matches, err)
	}
	rawEvent, err := os.ReadFile(matches[0])
	if err != nil {
		t.Fatal(err)
	}
	var ev map[string]any
	if err := json.Unmarshal(rawEvent, &ev); err != nil {
		t.Fatalf("inbox 事件不是 JSON: %v", err)
	}
	if ev["kind"] != "blocked" || ev["lane_id"] != fx.lane || ev["external_id"] != fx.sid ||
		ev["error_code"] != wantCode || ev["marker"] != wantCode+"_blocked" {
		t.Fatalf("inbox 身份/终局字段不对: %+v want code=%s sid=%s", ev, wantCode, fx.sid)
	}
	return ev
}

func assertDeployWindowMarked(t *testing.T, ev map[string]any) {
	t.Helper()
	if ev["requeue"] != true || ev["classification"] != "deploy-window" {
		t.Fatalf("部署窗 inbox 应带 requeue=true + classification=deploy-window: %+v", ev)
	}
}

func assertNotMarked(t *testing.T, ev map[string]any) {
	t.Helper()
	if v, ok := ev["requeue"]; ok && v != false {
		t.Fatalf("普通终局不得带 requeue 标记: %+v", ev)
	}
	if v, ok := ev["classification"]; ok && v != "" {
		t.Fatalf("普通终局不得带 classification 分型: %+v", ev)
	}
}

// P1：admin socket 全程缺失（部署重建窗），预算耗尽 → 新码 + requeue 标记。
func TestCredDeployWindowSocketMissingRequeueMarked(t *testing.T) {
	fx := newCredDeployWindowFixture(t, "lane-deploy-window-p1")
	sock := filepath.Join(shortSocketDir(t), "admin.sock")
	fx.r.credDispatch = &credDispatchIssuer{cfg: credDispatchConfig{AdminSocket: sock}}
	code, _ := fx.r.runQueuedDispatch([]preflight.Target{{}}, "credential plane deploy window: admin socket missing")
	ev := fx.assertQueueTerminal(t, code, "dispatch_queue_exhausted_cred_deploy_window")
	assertDeployWindowMarked(t, ev)
}

// P2：lease token 文件缺失（同为部署窗瞬时条件），预算耗尽 → 新码 + 标记。
func TestCredDeployWindowLeaseTokenMissingRequeueMarked(t *testing.T) {
	fx := newCredDeployWindowFixture(t, "lane-deploy-window-p2")
	fx.r.credDispatch = &credDispatchIssuer{cfg: credDispatchConfig{
		Mode:           credDispatchModeLease,
		LeaseTokenFile: filepath.Join(t.TempDir(), "missing-lease.token"),
	}}
	code, _ := fx.r.runQueuedDispatch([]preflight.Target{{}}, "credential plane deploy window: lease token missing")
	ev := fx.assertQueueTerminal(t, code, "dispatch_queue_exhausted_cred_deploy_window")
	assertDeployWindowMarked(t, ev)
}

// N1：普通无候选耗尽（cred 面无碍）→ 旧码 + 无标记。
func TestCredDeployWindowOrdinaryExhaustedNotMarked(t *testing.T) {
	fx := newCredDeployWindowFixture(t, "lane-deploy-window-n1")
	code, _ := fx.r.runQueuedDispatch(nil, "insufficient serviceable=2 min_serving_unmet")
	ev := fx.assertQueueTerminal(t, code, "dispatch_queue_exhausted")
	assertNotMarked(t, ev)
}

// N2：曾 hold、cred 面恢复后再普通耗尽 → 旧码 + 无标记（不跨轮次粘性）。
func TestCredDeployWindowRecoveredThenOrdinaryNotMarked(t *testing.T) {
	fx := newCredDeployWindowFixture(t, "lane-deploy-window-n2")
	sock := filepath.Join(shortSocketDir(t), "admin.sock")
	fx.r.credDispatch = &credDispatchIssuer{cfg: credDispatchConfig{AdminSocket: sock}}
	ready := make(chan net.Listener, 1)
	go func() {
		time.Sleep(150 * time.Millisecond)
		l, err := net.Listen("unix", sock)
		if err != nil {
			ready <- nil
			return
		}
		ready <- l
	}()
	code, _ := fx.r.runQueuedDispatch(nil, "credential plane deploy window: admin socket missing")
	if l := <-ready; l != nil {
		defer l.Close()
	}
	ev := fx.assertQueueTerminal(t, code, "dispatch_queue_exhausted")
	assertNotMarked(t, ev)
}

// N3：hold 期间 ctx 取消 → 旧码 + 无标记（取消不是部署窗耗尽）。
func TestCredDeployWindowCtxCancelNotMarked(t *testing.T) {
	fx := newCredDeployWindowFixture(t, "lane-deploy-window-n3")
	t.Setenv("BRIDGE_DISPATCH_WAIT", "5s")
	sock := filepath.Join(shortSocketDir(t), "admin.sock")
	fx.r.credDispatch = &credDispatchIssuer{cfg: credDispatchConfig{AdminSocket: sock}}
	ctx, cancel := context.WithCancel(context.Background())
	fx.r.ctx = ctx
	go func() {
		time.Sleep(150 * time.Millisecond)
		cancel()
	}()
	code, _ := fx.r.runQueuedDispatch([]preflight.Target{{}}, "credential plane deploy window: admin socket missing")
	ev := fx.assertQueueTerminal(t, code, "dispatch_queue_exhausted")
	assertNotMarked(t, ev)
}
