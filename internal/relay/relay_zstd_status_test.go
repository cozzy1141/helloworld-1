package relay

// §1.2 启用真行探针（fail-first）：执行端注册 zstd 协商状态必须有对外暴露口。
// 此前 ag.zstd 只在进程内，BackendStatus / relay-status 无 per-agent zstd，
// 现网探针读到的 executor zstd=false 无出处。口径：
//   - backend_states[].zstd_negotiated：该后端当前注册 agent 是否已协商
//     stream-level zstd（relay mode=on 且注册声明 zstd 版本匹配才 true）。
//   - backend_states[].agent_registered：区分「无 agent 挂载」与「旧客户端
//     已注册但未协商」——两者 zstd_negotiated 都是显式 false，永不冒充 true。
//   - agents_zstd：本 group 已协商 agent 数（/v1/stats 与 relay-status 同名）。
// 字段不带 omitempty：false 必须显式出现在 JSON 里，探针读到缺失字段
// （旧 relay）应判 UNKNOWN，而不是默认 true/false。

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/stickland1101/bridge/internal/tunnel"
)

func backendStatusOf(t *testing.T, f *fixture, name string) BackendStatus {
	t.Helper()
	for _, bs := range f.rs.BackendStatuses() {
		if bs.Name == name {
			return bs
		}
	}
	t.Fatalf("BackendStatuses missing %q: %+v", name, f.rs.BackendStatuses())
	return BackendStatus{}
}

func TestBackendStatusZstdNegotiatedOnModeOn(t *testing.T) {
	f := newFixture(t, Config{ZstdMode: "on"})
	f.executor(echoHandler())

	bs := backendStatusOf(t, f, "agent")
	if !bs.AgentRegistered {
		t.Fatalf("agent_registered=false after register: %+v", bs)
	}
	if !bs.ZstdNegotiated {
		t.Fatalf("zstd_negotiated=false, want true (mode=on + zstd=1 declared): %+v", bs)
	}
	raw, err := json.Marshal(bs)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(raw), `"zstd_negotiated":true`) {
		t.Fatalf("JSON missing explicit zstd_negotiated:true: %s", raw)
	}
	if got := f.rs.AgentsZstd(); got != 1 {
		t.Fatalf("AgentsZstd=%d want 1", got)
	}
}

func TestBackendStatusZstdLegacyClientExplicitFalse(t *testing.T) {
	f := newFixture(t, Config{ZstdMode: "on"})
	m := dialLegacyExecutor(t, f)
	srv := &http.Server{Handler: echoHandler()}
	go srv.Serve(tunnel.NewListener(m, "tunnel://agent"))
	t.Cleanup(func() { srv.Close(); m.Close() })
	f.waitAgents(1)

	bs := backendStatusOf(t, f, "agent")
	if !bs.AgentRegistered {
		t.Fatalf("legacy agent should be registered: %+v", bs)
	}
	if bs.ZstdNegotiated {
		t.Fatalf("legacy client (no zstd declaration) must not report negotiated: %+v", bs)
	}
	raw, _ := json.Marshal(bs)
	if !strings.Contains(string(raw), `"zstd_negotiated":false`) {
		t.Fatalf("JSON must carry explicit false, not omit: %s", raw)
	}
	if got := f.rs.AgentsZstd(); got != 0 {
		t.Fatalf("AgentsZstd=%d want 0", got)
	}
}

func TestBackendStatusZstdShadowAndOffNotNegotiated(t *testing.T) {
	for _, mode := range []string{"shadow", "off", ""} {
		f := newFixture(t, Config{ZstdMode: mode})
		f.executor(echoHandler())
		bs := backendStatusOf(t, f, "agent")
		if !bs.AgentRegistered || bs.ZstdNegotiated {
			t.Fatalf("mode=%q: registered=%v negotiated=%v, want true/false",
				mode, bs.AgentRegistered, bs.ZstdNegotiated)
		}
		if got := f.rs.AgentsZstd(); got != 0 {
			t.Fatalf("mode=%q AgentsZstd=%d want 0", mode, got)
		}
	}
}

func TestBackendStatusZstdNoAgentNotTrue(t *testing.T) {
	f := newFixture(t, Config{ZstdMode: "on"})
	// 无 agent 挂载：若有行，agent_registered/zstd_negotiated 必须双 false；
	// 缺行同样不许被探针读成 true（这里只断言不出现 true）。
	for _, bs := range f.rs.BackendStatuses() {
		if bs.ZstdNegotiated || bs.AgentRegistered {
			t.Fatalf("no agent mounted but status claims registered/negotiated: %+v", bs)
		}
	}
	if got := f.rs.AgentsZstd(); got != 0 {
		t.Fatalf("AgentsZstd=%d want 0 with no agents", got)
	}
}
