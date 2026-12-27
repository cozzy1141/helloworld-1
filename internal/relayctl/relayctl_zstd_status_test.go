package relayctl

// §1.2：relay-status.json 透传 per-backend zstd 协商状态与 group 级
// agents_zstd 计数，字段名与 relay.BackendStatus / /v1/stats 一致，
// false 显式落盘（探针缺字段=UNKNOWN，不冒充）。

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestGroupStatusZstdFieldsRoundTrip(t *testing.T) {
	one, tru, fls := 1, true, false
	st := StatusFile{Version: Version, Groups: []GroupStatus{{
		ID: "18881", Enabled: true, Agents: 2, AgentsZstd: &one,
		BackendStates: []BackendStatus{
			{Name: "agent", Listen: true, AgentRegistered: &tru, ZstdNegotiated: &tru},
			{Name: "legacy", Listen: true, AgentRegistered: &tru, ZstdNegotiated: &fls},
		},
	}}}
	raw, err := json.Marshal(st)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{
		`"agents_zstd":1`, `"zstd_negotiated":true`, `"zstd_negotiated":false`,
		`"agent_registered":true`,
	} {
		if !strings.Contains(string(raw), want) {
			t.Fatalf("relay-status JSON missing %s: %s", want, raw)
		}
	}
	var back StatusFile
	if err := json.Unmarshal(raw, &back); err != nil {
		t.Fatal(err)
	}
	g := back.Groups[0]
	if g.AgentsZstd == nil || *g.AgentsZstd != 1 ||
		g.BackendStates[0].ZstdNegotiated == nil || !*g.BackendStates[0].ZstdNegotiated ||
		g.BackendStates[1].ZstdNegotiated == nil || *g.BackendStates[1].ZstdNegotiated ||
		g.BackendStates[1].AgentRegistered == nil || !*g.BackendStates[1].AgentRegistered {
		t.Fatalf("round-trip mismatch: %+v", g)
	}
}
