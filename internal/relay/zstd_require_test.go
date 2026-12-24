package relay

import (
	"encoding/json"
	"strings"
	"testing"
)

// frames=0 根治：执行端 env BRIDGE_RELAY_ZSTD=on 时，REGISTER ack 未确认
// 支持的 zstd 版本必须 fail-close 报错（旧 binary/relay 未开/能力缺失都
// 不许静默明文透传）；off/shadow/未设保持旧兼容语义不报错。
// 注：trafficc 已升 relayzstd v2，ack 为 zstd=<协商版本>（1 或 2 皆可），
// 原 frames 包只认 zstd=1 的断言在此适配，禁把 v2 协商误判为未协商。
func TestRequireZstdNegotiatedFailClose(t *testing.T) {
	if err := requireZstdNegotiated("on", "OK mux=2"); err == nil {
		t.Fatal("env=on 且 ack 无 zstd 应 fail-close 报错")
	} else if !strings.Contains(err.Error(), "zstd") {
		t.Fatalf("报错应点名 zstd 能力缺口: %v", err)
	}
	for _, ack := range []string{"OK mux=2 zstd=1", "OK mux=2 zstd=2"} {
		if err := requireZstdNegotiated("on", ack); err != nil {
			t.Fatalf("env=on 且 ack %q 应通过: %v", ack, err)
		}
	}
	if err := requireZstdNegotiated("on", "OK mux=2 zstd=99"); err == nil {
		t.Fatal("env=on 且 ack zstd 版本不支持应 fail-close 报错")
	}
	for _, mode := range []string{"", "off", "shadow"} {
		if err := requireZstdNegotiated(mode, "OK mux=2"); err != nil {
			t.Fatalf("env=%q 不应 fail-close: %v", mode, err)
		}
	}
}

// REGISTER 须带执行端 version 回读（此前 backend_states/REGISTER 无
// version，lease agent 身份 UNKNOWN 无回读面；trafficc 已以
// registerMsg.Version + BackendStatus.agent_version 落地，本测试锁之）。
func TestRegisterMsgCarriesAgentVersion(t *testing.T) {
	raw, err := json.Marshal(registerMsg{Name: "kaggle-canary", Version: "0.1.29", Zstd: 2})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(raw), `"version":"0.1.29"`) {
		t.Fatalf("registerMsg 缺 version 字段: %s", raw)
	}
	var back registerMsg
	if err := json.Unmarshal(raw, &back); err != nil || back.Version != "0.1.29" {
		t.Fatalf("version 往返失败: %+v err=%v", back, err)
	}
	st, err := json.Marshal(BackendStatus{AgentVersion: "0.1.29", ZstdNegotiated: true})
	if err != nil || !strings.Contains(string(st), `"agent_version":"0.1.29"`) {
		t.Fatalf("BackendStatus 缺 agent_version 回读: %s err=%v", st, err)
	}
}
