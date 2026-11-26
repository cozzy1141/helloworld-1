package main

import (
	"testing"

	"github.com/stickland1101/bridge/internal/agents"
)

// agent create 的驱动表必须包含 codebuddy-remote，且默认按需。
func TestAgentCommandKnowsCodebuddy(t *testing.T) {
	d, ok := agents.Get("codebuddy-remote")
	if !ok {
		t.Fatal("cmd/bridge 依赖的驱动表里没有 codebuddy-remote")
	}
	if d.Resident {
		t.Error("codebuddy-remote 默认应按需")
	}
}

// cmdAgent 只接管 create/list；其余子命令应走通用层而非本文件。
// 这里只验证分派不会 panic 在未知参数上（help 走 usage）。
func TestAgentUsageMentionsCreateAndList(t *testing.T) {
	for _, want := range []string{"create", "list"} {
		if !containsStr(agentUsage, want) {
			t.Errorf("usage 缺 %q", want)
		}
	}
}

func containsStr(s, sub string) bool {
	for i := 0; i+len(sub) <= len(s); i++ {
		if s[i:i+len(sub)] == sub {
			return true
		}
	}
	return false
}
