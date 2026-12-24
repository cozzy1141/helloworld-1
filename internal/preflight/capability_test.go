package preflight

import (
	"context"
	"sort"
	"strings"
	"testing"

	"github.com/stickland1101/bridge/internal/client"
	"github.com/stickland1101/bridge/internal/execcap"
)

// windows（自报完整）+ linux（旧端只报 os）+ old（全不报）。
func capChoose(t *testing.T, req execcap.Capability) Plan {
	t.Helper()
	win := healthServer(t, client.Health{OK: true, Name: "unicom-win", Session: true,
		MaxJobs: 2, MaxSessions: 2, OS: "windows", Arch: "amd64", Shell: "powershell", PathStyle: "windows",
		ProcessModel: "job-object", Signals: []string{"ctrl-c"}, ServiceManager: "scm", EnvType: "resident"})
	lin := healthServer(t, client.Health{OK: true, Name: "linux-box", Session: true,
		MaxJobs: 2, MaxSessions: 2, OS: "linux", Arch: "amd64", Shell: "bash", PathStyle: "posix",
		ProcessModel: "posix-process-group", Signals: []string{"term", "kill"},
		ServiceManager: "systemd", EnvType: "container"})
	old := healthServer(t, client.Health{OK: true, Name: "old-box", Session: true,
		MaxJobs: 2, MaxSessions: 2})
	rows := []map[string]any{
		{"name": "unicom-win", "url": win.URL, "kind": "resident", "priority": 1, "session": true, "exec": true},
		{"name": "linux-box", "url": lin.URL, "kind": "resident", "priority": 2, "session": true, "exec": true},
		{"name": "old-box", "url": old.URL, "kind": "resident", "priority": 3, "session": true, "exec": true},
	}
	rt := loadRouter(t, backends(t, rows))
	plan, err := Choose(context.Background(), rt, testManager(t, nil, "", ""),
		Options{NeedSession: true, Agent: "pi", Require: req})
	if err != nil {
		t.Fatal(err)
	}
	return plan
}

func capOrderedNames(p Plan) []string {
	var out []string
	for _, tg := range p.Ordered {
		out = append(out, tg.Backend.Name)
	}
	sort.Strings(out) // 候选集断言与动态打分顺序无关
	return out
}

func TestCapabilityMatchingDispatch(t *testing.T) {
	plan := capChoose(t, execcap.Capability{Shell: "posix", PathStyle: "posix"})
	if got := strings.Join(capOrderedNames(plan), ","); got != "linux-box,old-box" {
		t.Fatalf("posix 需求候选=%s rejected=%s", got, plan.RejectedText())
	}
	if !strings.Contains(plan.Rejected["unicom-win"], "capability") {
		t.Fatalf("windows 拒绝原因应说明 capability：%q", plan.Rejected["unicom-win"])
	}

	plan = capChoose(t, execcap.Capability{Shell: "powershell", PathStyle: "windows"})
	if got := strings.Join(capOrderedNames(plan), ","); got != "old-box,unicom-win" {
		t.Fatalf("powershell 需求候选=%s rejected=%s", got, plan.RejectedText())
	}

	// 无需求：行为不变，三台全候选（旧端 unknown 兼容）。
	plan = capChoose(t, execcap.Capability{})
	if len(plan.Ordered) != 3 {
		t.Fatalf("无需求候选=%v rejected=%s", capOrderedNames(plan), plan.RejectedText())
	}
}

func TestCapabilityRequirementFromEnv(t *testing.T) {
	t.Setenv(execcap.EnvRequireOS, "windows")
	plan := capChoose(t, execcap.Capability{})
	if got := strings.Join(capOrderedNames(plan), ","); got != "old-box,unicom-win" {
		t.Fatalf("env 需求候选=%s rejected=%s", got, plan.RejectedText())
	}
}
