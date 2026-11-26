package agents

// Antigravity 的 spec 渲染：以现有 remote spec（qoder-remote 模板）为准，
// 只替换驱动差异部分。密钥绝不进 spec：AGY_LLM_GATEWAY_API_KEY 只出现在
// -env 转发名单里，值只活在控制面 ~/.config/bridge/acp-remote.env 中。

import (
	"encoding/json"
	"fmt"
	"sort"
	"strings"
)

// remoteSpec 是 codeg 自定义 agent 注册用的完整 spec body 形状
// （与 ~/.local/state/bridge/custom-agent-*.json 一致）。
type remoteSpec struct {
	RegistryID        string         `json:"registryId"`
	Name              string         `json:"name"`
	Description       string         `json:"description"`
	Version           string         `json:"version"`
	DistributionKind  string         `json:"distributionKind"`
	Spec              remoteSpecCore `json:"spec"`
	IconURL           *string        `json:"iconUrl"`
	Source            string         `json:"source"`
	SkillsSharedStore bool           `json:"skillsSharedStore"`
	SkillsDir         *string        `json:"skillsDir"`
	SupportsMcp       bool           `json:"supportsMcp"`
	VersionProbe      *string        `json:"versionProbe"`
}

type remoteSpecCore struct {
	Binary map[string]remoteSpecPlatform `json:"binary"`
}

type remoteSpecPlatform struct {
	Archive string            `json:"archive"`
	Cmd     string            `json:"cmd"`
	Args    []string          `json:"args"`
	Env     map[string]string `json:"env"`
	SHA256  string            `json:"sha256"`
}

// RenderAntigravitySpec 按驱动渲染指定 registryID 的 spec JSON。
// registryID 为 antigravity-remote 时是正式注册；其它值（如一次性
// test-antigravity-20261126）是验证注册，名字与 BRIDGE_MARK 会带 test
// 标记以免与正式项混淆，adapter 与认证配置完全相同。
func RenderAntigravitySpec(registryID string) ([]byte, error) {
	d, err := MustGet("antigravity-remote")
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(registryID) == "" {
		return nil, fmt.Errorf("registryID 为空")
	}
	name, desc := d.DisplayName, d.Description
	markBase := strings.TrimSuffix(registryID, "-remote")
	if registryID != d.RegistryID {
		name += " (test)"
		desc += "（一次性验证注册：" + registryID + "，验证后删除）"
	}
	// -set 按 key 排序，保证渲染稳定。
	setKeys := make([]string, 0, len(d.Env))
	for k := range d.Env {
		setKeys = append(setKeys, k)
	}
	sort.Strings(setKeys)
	args := []string{
		"-backend", "agent",
		"-adapter", d.AdapterPath,
		"-env", d.Auth.EnvKey,
	}
	for _, k := range setKeys {
		args = append(args, "-set", k+"="+d.Env[k])
	}
	// 注意：这里故意不写 -mcp-url。acp-remote 的默认值是公网 relay
	// wss://colab.uglycat.cc/v1/mcp，远端 wrapper（bridge-ws-mcp-client）
	// 拨它才能通。之前模板里的 ws://127.0.0.1:18996/v1/mcp 是控制面
	// 回环地址，远端根本没人在听：Antigravity 的 harness 会在 MCP
	// 连接上卡 5 分钟然后整个 turn 失败（2026-11-26 Colab 实测），
	// 而 Pi（丢弃 MCP）/ Qoder（不阻塞）碰巧不受影响。不要把它加回来。
	args = append(args,
		"-log",
		"-mcp-wrapper", "/work/.bridge/bin/codeg-mcp",
		"-fallback",
		"--",
	)
	args = append(args, d.ACPArgs...)
	spec := remoteSpec{
		RegistryID:        registryID,
		Name:              name,
		Description:       desc,
		Version:           "0.1.0",
		DistributionKind:  "binary",
		Source:            "registry",
		SkillsSharedStore: false,
		SupportsMcp:       true,
		Spec: remoteSpecCore{
			Binary: map[string]remoteSpecPlatform{
				"linux-x86_64": {
					Archive: "http://127.0.0.1:18766/acp-remote.tar.gz",
					Cmd:     "./acp-remote",
					Args:    args,
					Env: map[string]string{
						"ACP_REMOTE_ENV_FILE":        "/home/collin/.config/bridge/acp-remote.env",
						"BRIDGE_CONFIG":              "/home/collin/.config/bridge/backends.json",
						"BRIDGE_HEARTBEAT":           "20",
						"BRIDGE_MARK":                "/home/collin/.local/state/ecs-router/" + markBase + "_active_sessions",
						"BRIDGE_RESUME_MAX_ATTEMPTS": "20",
						"BRIDGE_RESUME_MAX_WAIT_S":   "300",
						"BRIDGE_SHIM_RESUME":         "1",
						"CODEG_ACP_HOST_TOOLS":       "agent",
						"UV_THREADPOOL_SIZE":         "2",
					},
					SHA256: antigravityACPRemoteSHA256,
				},
			},
		},
	}
	// 现有 spec 文件用 1 格缩进，保持一致。
	return json.MarshalIndent(spec, "", " ")
}
