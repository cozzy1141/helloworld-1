package execcap

import (
	"fmt"
	"sort"
)

// Manifest 是节点注册时声明的能力清单（relay-multi-3 规格 §二）：
// 一套 manifest 一个匹配器，四类节点共用（executor/account/build/model，
// Actions=build、unicom/Colab/linux=executor、账号=account）。
// 声明≠验证≠实测：本结构只承载声明，MatchManifest 做硬过滤，
// 声明永不产生权限（见 AuthorizeRepo）。
type Manifest struct {
	NodeID     string            `json:"node_id"`
	Kind       string            `json:"kind"` // executor|account|build|model
	Generation int64             `json:"generation,omitempty"`
	Capability Capability        `json:"capability"`
	Toolchain  map[string]string `json:"toolchain,omitempty"`  // tool->版本，空/缺失=UNKNOWN
	Workspaces map[string]string `json:"workspaces,omitempty"` // repo->real|seed|absent
	CredRepos  []string          `json:"cred_repos,omitempty"` // 自报可达仓（只报仓名不报值）
	// MaxJobMinute 是外部硬限的单 job 时长上限（Actions 360）；0=UNKNOWN，
	// 不是不限——build 节点带时长需求时 UNKNOWN 硬过滤。
	MaxJobMinute int `json:"max_job_minutes,omitempty"`
}

// ManifestRequirement 是任务对 manifest 的硬需求；空字段=不要求。
type ManifestRequirement struct {
	Kind       string
	Capability Capability
	Toolchain  []string // 必须 probed 到版本的工具
	Repo       string   // 必须 real 的 workspace 仓
	CredRepo   string   // 必须自报可达的仓（仍需授权，见 AuthorizeRepo）
	JobMinutes int      // 任务预计时长，0=未声明
}

// Decision 是一次硬过滤的可回放记录：每候选一条，Reasons 是理由码，
// 选不中=parked(reason) 永不 cancelled 的依据。
type Decision struct {
	NodeID   string   `json:"node_id"`
	Accepted bool     `json:"accepted"`
	Reasons  []string `json:"reasons,omitempty"`
}

var manifestKinds = map[string]bool{"executor": true, "account": true, "build": true, "model": true}

// Validate 校验 manifest 取值域，写错在注册时报错而非静默不匹配。
func (m Manifest) Validate() error {
	if !manifestKinds[m.Kind] {
		return fmt.Errorf("manifest.kind %q 不支持（executor/account/build/model）", m.Kind)
	}
	if m.Generation < 0 || m.MaxJobMinute < 0 {
		return fmt.Errorf("manifest generation/max_job_minutes 不得为负")
	}
	for repo, state := range m.Workspaces {
		if state != "real" && state != "seed" && state != "absent" {
			return fmt.Errorf("manifest.workspaces[%q]=%q 不支持（real/seed/absent）", repo, state)
		}
	}
	return m.Capability.Validate()
}

// MatchManifest 硬过滤：与 Match 的旧端兼容放行不同，manifest 路径
// 关键字段 UNKNOWN（需求已声明、声明为空）即出局带 <field>_unknown，
// 不填 0、不派平台专属任务。全部理由一次收集，便于决策回放。
func MatchManifest(m Manifest, req ManifestRequirement) Decision {
	d := Decision{NodeID: m.NodeID}
	add := func(code string) { d.Reasons = append(d.Reasons, code) }
	if req.Kind != "" && m.Kind != req.Kind {
		add("kind_mismatch")
	}
	c, r := m.Capability.Normalize(), req.Capability.Normalize()
	scalars := []struct{ name, capVal, reqVal string }{
		{"os", c.OS, r.OS}, {"arch", c.Arch, r.Arch},
		{"path_style", c.PathStyle, r.PathStyle},
		{"process_model", c.ProcessModel, r.ProcessModel},
		{"service_manager", c.ServiceManager, r.ServiceManager},
		{"env_type", c.EnvType, r.EnvType},
	}
	for _, f := range scalars {
		switch {
		case f.reqVal == "":
		case f.capVal == "":
			add(f.name + "_unknown")
		case f.capVal != f.reqVal:
			add(f.name + "_mismatch")
		}
	}
	switch {
	case r.Shell == "":
	case c.Shell == "":
		add("shell_unknown")
	case !shellMatches(c.Shell, r.Shell):
		add("shell_mismatch")
	}
	if len(r.Signals) > 0 {
		if len(c.Signals) == 0 {
			add("signals_unknown")
		} else {
			have := make(map[string]bool, len(c.Signals))
			for _, s := range c.Signals {
				have[s] = true
			}
			for _, s := range r.Signals {
				if !have[s] {
					add("signals_missing")
					break
				}
			}
		}
	}
	tools := append([]string(nil), req.Toolchain...)
	sort.Strings(tools)
	for _, tool := range tools {
		if m.Toolchain[tool] == "" {
			add("toolchain_unknown:" + tool)
		}
	}
	if req.Repo != "" {
		switch m.Workspaces[req.Repo] {
		case "real":
		case "seed":
			add("workspace_seed")
		default:
			add("workspace_absent")
		}
	}
	if req.CredRepo != "" && !contains(m.CredRepos, req.CredRepo) {
		add("cred_repo_missing")
	}
	if req.JobMinutes > 0 {
		switch {
		case m.MaxJobMinute > 0 && req.JobMinutes > m.MaxJobMinute:
			add("job_too_long")
		case m.MaxJobMinute == 0 && m.Kind == "build":
			add("job_limit_unknown")
		}
	}
	d.Accepted = len(d.Reasons) == 0
	return d
}

// SelectManifests 对全部候选硬过滤，返回接受集与每候选一条 Decision
// （顺序与输入一致，供 decision 行回放）。
func SelectManifests(ms []Manifest, req ManifestRequirement) ([]Manifest, []Decision) {
	var accepted []Manifest
	decisions := make([]Decision, 0, len(ms))
	for _, m := range ms {
		d := MatchManifest(m, req)
		decisions = append(decisions, d)
		if d.Accepted {
			accepted = append(accepted, m)
		}
	}
	return accepted, decisions
}

// AuthorizeRepo 判断仓权限：只看 cred-broker/backends 登记的 granted，
// manifest 自报 CredRepos 写什么都不产生权限（声明不扩权）。
func AuthorizeRepo(m Manifest, granted []string, repo string) bool {
	_ = m // 声明在此故意不参与判定
	return contains(granted, repo)
}

// ShouldDeleteOnClose 是 generation fencing：旧连接关闭不得删新代
// 注册行，只有同代关闭才删。
func ShouldDeleteOnClose(current, closing int64) bool { return closing == current }

func contains(list []string, v string) bool {
	for _, s := range list {
		if s == v {
			return true
		}
	}
	return false
}
