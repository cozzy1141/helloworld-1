package platform

import "fmt"

// PathStyle 是路径风格声明（manifest path_style 字段取值）。
type PathStyle string

const (
	PathStylePOSIX   PathStyle = "posix"
	PathStyleWindows PathStyle = "windows"
)

// RenderLogical 把逻辑根+相对路径按 style 渲染为物理路径，是
// ParseLogicalPath+Render 的组合入口：字面量物理路径、逃逸、未知根、
// windows 保留名一律拒绝。
func RenderLogical(style PathStyle, roots map[string]string, root, rel string) (string, error) {
	base, ok := roots[root]
	if !ok || base == "" {
		return "", fmt.Errorf("platform: logical root %q not declared", root)
	}
	p, err := ParseLogicalPath(root + ":" + rel)
	if err != nil {
		return "", err
	}
	lr := LogicalRoots{Workspace: roots["workspace"], Temp: roots["tmp"], Home: roots["home"], Repo: roots["repo"]}
	return p.Render(lr, string(style))
}

// StopKill 是 ForceKill 的别名（停止三场景的强杀档）。
const StopKill = ForceKill

// StopStage 是某 OS 下停止计划的一步信号动作；Mechanism 明示该端
// 实现形态（进程组 / Job Object / taskkill 树杀 / 控制台事件）。
type StopStage struct {
	Signal    Signal
	Group     bool
	Mechanism string
}

// StopStages 按 OS 给出停止三场景的信号序。未知 OS 返回 nil——
// 不猜 POSIX 语义（毒候选根因）。停 turn 只 interrupt 单进程保会话；
// 停 session TERM 整组/整树后 KILL 兜底；强杀单步 KILL 整树。
func StopStages(os OS, mode StopMode) []StopStage {
	var tree, single string
	switch os {
	case OSLinux, OSDarwin:
		tree, single = "process-group", "signal"
	case OSWindows:
		tree, single = "job-object/taskkill-tree", "console-ctrl-event"
	default:
		return nil
	}
	switch mode {
	case StopTurn:
		return []StopStage{{Signal: SignalInt, Group: false, Mechanism: single}}
	case StopSession:
		return []StopStage{
			{Signal: SignalTerm, Group: true, Mechanism: tree},
			{Signal: SignalKill, Group: true, Mechanism: tree},
		}
	case ForceKill:
		return []StopStage{{Signal: SignalKill, Group: true, Mechanism: tree}}
	default:
		return nil
	}
}

// CapManifest 是执行端注册声明（platform 组字段，probed 真跑后填）：
// 声明≠验证≠实测，Match 只做硬过滤，声明不产生权限。
type CapManifest struct {
	OS               OS
	Arch             Arch
	PathStyle        PathStyle
	Shell            string
	Toolchain        map[string]string // tool->版本，空/缺失=UNKNOWN
	Workspaces       map[string]string // repo->real|seed|absent
	CredRepos        []string          // 自报可达仓，只报仓名
	Features         []string          // relay features（steer/drain…）
	LeaseExpiresAtMS *int64            // 常驻为 nil，禁填假到期
}

// Requirement 是任务对 CapManifest 的硬需求；空字段=不要求。
type Requirement struct {
	OS            OS
	PathStyle     PathStyle
	Tools         []string
	Workspace     string
	Feature       string
	CredRepo      string
	NowMS         int64
	MaxDurationMS int64
}

// Match 硬过滤并返回理由码（决策回放/parked reason）。granted 是
// cred-broker 登记的授权仓：manifest 自报 CredRepos 不产生权限，
// CredRepo 需求只认 granted。租约过期/剩余时长不足出局；常驻
// （LeaseExpiresAtMS=nil）不因时长过滤。
func Match(m CapManifest, req Requirement, granted []string) (bool, []string) {
	var reasons []string
	if req.OS != "" && m.OS != req.OS {
		reasons = append(reasons, "os_mismatch")
	}
	if req.PathStyle != "" && m.PathStyle != req.PathStyle {
		reasons = append(reasons, "path_style_mismatch")
	}
	for _, tool := range req.Tools {
		if m.Toolchain[tool] == "" {
			reasons = append(reasons, "toolchain_unknown:"+tool)
		}
	}
	if req.Workspace != "" {
		switch m.Workspaces[req.Workspace] {
		case "real":
		case "seed":
			reasons = append(reasons, "workspace_seed:"+req.Workspace)
		default:
			reasons = append(reasons, "workspace_absent:"+req.Workspace)
		}
	}
	if req.Feature != "" && !hasString(m.Features, req.Feature) {
		reasons = append(reasons, "feature_absent:"+req.Feature)
	}
	if req.CredRepo != "" && !hasString(granted, req.CredRepo) {
		reasons = append(reasons, "cred_not_granted:"+req.CredRepo)
	}
	if m.LeaseExpiresAtMS != nil {
		exp := *m.LeaseExpiresAtMS
		switch {
		case req.NowMS > exp:
			reasons = append(reasons, "lease_expired")
		case req.MaxDurationMS > 0 && req.NowMS+req.MaxDurationMS > exp:
			reasons = append(reasons, "lease_too_short")
		}
	}
	return len(reasons) == 0, reasons
}

func hasString(list []string, v string) bool {
	for _, s := range list {
		if s == v {
			return true
		}
	}
	return false
}

// CurrentManifest 返回本机声明骨架：OS/Arch/Shell/PathStyle 与
// Current() 一致，toolchain/workspace/lease 不自造（probed 后由
// 注册方补，常驻 lease 保持 nil）。
func CurrentManifest() CapManifest {
	p := Current()
	info := p.Info()
	style := PathStylePOSIX
	if info.OS == OSWindows {
		style = PathStyleWindows
	}
	return CapManifest{OS: info.OS, Arch: info.Arch, PathStyle: style, Shell: p.Shell().Name}
}
