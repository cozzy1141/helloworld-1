package executor

import (
	"strings"
	"testing"
)

// frames=0 根治：bootstrap 包必须把 BRIDGE_RELAY_ZSTD=on 注入执行端 serve
// 的环境（此前只有 relay 侧 env，执行端从未注入）。四种 profile 全覆盖，
// 且包内须带能力回读断言说明（version + REGISTER zstd=true），缺能力时
// serve fail-close 报错而不是静默明文。
func TestRenderBootstrapPackageInjectsRelayZstd(t *testing.T) {
	for _, profile := range []string{BootstrapVMSystemd, BootstrapKernelBlocking, BootstrapDocker, BootstrapWindows} {
		p := Policy{Name: "kaggle-canary", Provider: "kaggle", Roots: []string{"/work"}}
		p.Bootstrap = Bootstrap{Profile: profile}
		out := RenderBootstrapPackage(p)
		if !strings.Contains(out, "BRIDGE_RELAY_ZSTD=on") && !strings.Contains(out, "BRIDGE_RELAY_ZSTD='on'") {
			t.Errorf("profile %s: bootstrap 包未注入 BRIDGE_RELAY_ZSTD=on:\n%s", profile, out)
		}
		if !strings.Contains(out, "zstd") || !strings.Contains(out, "version") {
			t.Errorf("profile %s: bootstrap 包缺 zstd 能力/version 回读断言说明:\n%s", profile, out)
		}
	}
}
