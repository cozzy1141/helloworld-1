package dash

import (
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/stickland1101/bridge/internal/client"
	"github.com/stickland1101/bridge/internal/router"
	"github.com/stickland1101/bridge/internal/sched"
)

// settingsBackend 是面板展示/回传的单个后端。Token 绝不回显：
// 只给 has_token（是否配了密钥）与 token_file/token_env（密钥来源）。
type settingsBackend struct {
	Name          string   `json:"name"`
	URL           string   `json:"url"`
	Priority      int      `json:"priority"`
	MaxConcurrent int      `json:"max_concurrent"`
	Local         bool     `json:"local"`
	Kind          string   `json:"kind"`
	Session       bool     `json:"session"`
	Exec          bool     `json:"exec"`
	Agents        []string `json:"agents,omitempty"`
	TokenFile     string   `json:"token_file,omitempty"`
	TokenEnv      string   `json:"token_env,omitempty"`
	HasToken      bool     `json:"has_token"`
}

// settingsBackendIn 是 save_backends 的回传项：比展示项多一个 token 字段。
// token 为空表示“保留磁盘原值”，不能用空覆盖。
type settingsBackendIn struct {
	settingsBackend
	Token string `json:"token,omitempty"`
}

// settingsView 是 /api/settings 的返回体。
type settingsView struct {
	OK       bool                `json:"ok"`
	Backends []settingsBackend   `json:"backends"`
	Sched    sched.Policy        `json:"sched"`
	Routing  sched.RoutingPolicy `json:"routing"`
	// MaxLoadPerCPU 是 backends.json 顶层的 max_load_per_cpu：preflight
	// 的负载门阈值（Load1 > CPU × 该值即拒收），缺省 1.0。
	MaxLoadPerCPU float64           `json:"max_load_per_cpu"`
	Paths         map[string]string `json:"paths"`
	Error         string            `json:"error,omitempty"`
}

// settingsViewOf 读当前磁盘配置拼视图：后端列表脱敏，sched 全量返回
// （sched.json 不含密钥）；routing 单独抽出来方便前端渲染表单。
func (c *Collector) settingsViewOf() settingsView {
	v := settingsView{
		OK:       true,
		Backends: []settingsBackend{},
		Paths:    map[string]string{"backends": c.cfg.BackendsPath, "sched": c.cfg.SchedPolicyPath},
	}
	for _, b := range c.rt.Config().Backends {
		v.Backends = append(v.Backends, settingsBackend{
			Name: b.Name, URL: b.URL, Priority: b.Priority,
			MaxConcurrent: b.MaxConcurrent, Local: b.Local, Kind: b.Kind,
			Session: b.Session, Exec: b.Exec, Agents: b.Agents,
			TokenFile: b.TokenFile, TokenEnv: b.TokenEnv,
			HasToken: b.Token != "",
		})
	}
	pol, err := sched.LoadPolicy(c.cfg.SchedPolicyPath)
	if err != nil {
		v.Error = "读取 sched.json 失败：" + err.Error()
		pol = sched.DefaultPolicy()
	}
	v.Sched = pol
	v.Routing = pol.Routing
	v.MaxLoadPerCPU = c.rt.Config().MaxLoadPerCPU
	return v
}

// handleSettings 读写分流与后端配置。
//
// GET 只读、脱敏，不要求 admin（Handler 层的认证仍在）。
// POST 要求 admin + X-Bridge-Dash 头（requireAdmin），按 op 分发，
// 服务端先校验再落盘，落盘前写 .bak-<时间戳> 备份。
func (c *Collector) handleSettings(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		writeJSON(w, c.settingsViewOf())
		return
	case http.MethodPost:
	default:
		writeJSONStatus(w, http.StatusMethodNotAllowed, map[string]any{"ok": false, "error": "只接受 GET / POST"})
		return
	}
	if !c.requireAdmin(w, r, "settings", "") {
		return
	}
	var req struct {
		Op       string               `json:"op"` // save_sched | save_backends | save_routing
		Routing  *sched.RoutingPolicy `json:"routing"`
		Sched    *sched.Policy        `json:"sched"`
		Backends []settingsBackendIn  `json:"backends"`
		// MaxLoadPerCPU 只在 save_backends 时用；nil 表示保持磁盘原值。
		MaxLoadPerCPU *float64 `json:"max_load_per_cpu"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&req); err != nil {
		writeJSONStatus(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "bad json"})
		return
	}
	var err error
	switch req.Op {
	case "save_sched":
		err = c.saveSched(req.Sched)
	case "save_routing":
		err = c.saveRouting(req.Routing)
	case "save_backends":
		err = c.saveBackends(req.Backends, req.MaxLoadPerCPU)
	default:
		writeJSONStatus(w, http.StatusBadRequest, map[string]any{"ok": false,
			"error": "op 只能是 save_sched/save_backends/save_routing"})
		return
	}
	if err != nil {
		c.audit(r, "settings", req.Op, false, err.Error())
		writeJSONStatus(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	c.audit(r, "settings", req.Op, true, "")
	writeJSON(w, c.settingsViewOf())
}

// validateRouting 严格校验分流字段：非法值直接拒绝落盘（而不是静默回落——
// 文件加载时的 normalize 回落是防御，写入口要让调用方立刻知道配错了）。
// known 是 backends.json 里的后端名：Order 非空时即为候选集全集，
// 名字写错一个就会把后端滤掉，所以未知名字直接拒绝（并在错误里点名）。
func validateRouting(rt sched.RoutingPolicy, known []string) error {
	switch rt.Mode {
	case "", sched.RoutingModePriority, sched.RoutingModeBalance:
	default:
		return fmt.Errorf("routing.mode 非法：%q（只能是 priority/balance）", rt.Mode)
	}
	switch rt.BalanceMetric {
	case "", sched.BalanceMetricScore, sched.BalanceMetricSessions, sched.BalanceMetricLoad:
	default:
		return fmt.Errorf("routing.balance_metric 非法：%q（只能是 score/sessions/load）", rt.BalanceMetric)
	}
	for _, n := range rt.Order {
		found := false
		for _, k := range known {
			if k == n {
				found = true
				break
			}
		}
		if !found {
			return fmt.Errorf("routing.order 含未知后端 %q（不在 backends.json 中）", n)
		}
	}
	return nil
}

// knownBackendNames 返回 backends.json 里配置的后端名，供 Order 校验。
func (c *Collector) knownBackendNames() []string {
	var out []string
	if c.rt == nil {
		return out
	}
	for _, b := range c.rt.Config().Backends {
		out = append(out, b.Name)
	}
	return out
}

// validatePolicyFile 把候选策略写进临时文件再用 LoadPolicy 解析一遍：
// 既校验 JSON 结构，也跑 normalize（非法值纠正后能被调用方读回）。
func validatePolicyFile(pol sched.Policy) (sched.Policy, error) {
	raw, err := json.Marshal(pol)
	if err != nil {
		return pol, err
	}
	f, err := os.CreateTemp("", ".sched-validate-*")
	if err != nil {
		return pol, err
	}
	name := f.Name()
	defer os.Remove(name)
	if _, err := f.Write(raw); err != nil {
		f.Close()
		return pol, err
	}
	if err := f.Close(); err != nil {
		return pol, err
	}
	return sched.LoadPolicy(name)
}

// saveSched 全量保存 sched.json（含 routing 段）。
func (c *Collector) saveSched(pol *sched.Policy) error {
	if c.cfg.SchedPolicyPath == "" {
		return fmt.Errorf("未配置调度策略文件")
	}
	if pol == nil {
		return fmt.Errorf("缺少 sched 配置")
	}
	if err := validateRouting(pol.Routing, c.knownBackendNames()); err != nil {
		return err
	}
	checked, err := validatePolicyFile(*pol)
	if err != nil {
		return fmt.Errorf("sched 配置非法：%w", err)
	}
	if _, err := backupFile(c.cfg.SchedPolicyPath); err != nil {
		return err
	}
	return sched.SavePolicy(c.cfg.SchedPolicyPath, checked)
}

// saveRouting 只改 sched.json 的 routing 段，其余字段原样保留。
func (c *Collector) saveRouting(rt *sched.RoutingPolicy) error {
	if c.cfg.SchedPolicyPath == "" {
		return fmt.Errorf("未配置调度策略文件")
	}
	if rt == nil {
		return fmt.Errorf("缺少 routing 配置")
	}
	if err := validateRouting(*rt, c.knownBackendNames()); err != nil {
		return err
	}
	pol, err := sched.LoadPolicy(c.cfg.SchedPolicyPath)
	if err != nil {
		return fmt.Errorf("读取现有 sched.json 失败：%w", err)
	}
	pol.Routing = *rt
	checked, err := validatePolicyFile(pol)
	if err != nil {
		return fmt.Errorf("sched 配置非法：%w", err)
	}
	if _, err := backupFile(c.cfg.SchedPolicyPath); err != nil {
		return err
	}
	return sched.SavePolicy(c.cfg.SchedPolicyPath, checked)
}

// saveBackends 全量保存 backends.json：按 name 合并，未传 token 的后端
// 保留磁盘原值；maxLoad 非空时同时改顶层 max_load_per_cpu（preflight
// 负载门，>0 才接受）；落盘后调 Router.Reload() 热重载本实例，失败则回滚文件。
func (c *Collector) saveBackends(req []settingsBackendIn, maxLoad *float64) error {
	path := c.cfg.BackendsPath
	if path == "" {
		return fmt.Errorf("未配置后端文件")
	}
	if req == nil {
		return fmt.Errorf("缺少 backends 配置")
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return fmt.Errorf("读取现有 backends.json 失败：%w", err)
	}
	var disk router.Config
	if err := json.Unmarshal(raw, &disk); err != nil {
		return fmt.Errorf("现有 backends.json 解析失败：%w", err)
	}
	merged, err := mergeBackends(disk.Backends, req)
	if err != nil {
		return err
	}
	disk.Backends = merged
	if maxLoad != nil {
		if *maxLoad <= 0 {
			return fmt.Errorf("max_load_per_cpu 必须 > 0，得到 %v", *maxLoad)
		}
		disk.MaxLoadPerCPU = *maxLoad
	} else if disk.MaxLoadPerCPU <= 0 {
		// 文件里没写该键时 Load 会默认 1.0；落盘时写明生效值，避免
		// 文件里留一个会被 Load 纠正的 0。
		disk.MaxLoadPerCPU = 1.0
	}
	out, err := json.MarshalIndent(disk, "", "  ")
	if err != nil {
		return err
	}
	// 先用 router.Load 在临时文件上校验一遍（结构 + token 解析）。
	f, err := os.CreateTemp("", ".backends-validate-*")
	if err != nil {
		return err
	}
	name := f.Name()
	defer os.Remove(name)
	if _, err := f.Write(append(out, '\n')); err != nil {
		f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	if _, err := router.Load(name); err != nil {
		return fmt.Errorf("backends 配置非法：%w", err)
	}
	bak, err := backupFile(path)
	if err != nil {
		return err
	}
	if err := atomicWriteFile(path, append(out, '\n')); err != nil {
		return err
	}
	if err := c.rt.Reload(path); err != nil {
		// Reload 失败：回滚文件并报错（内存里的旧 Router 不动）。
		if bak != "" {
			if raw, rerr := os.ReadFile(bak); rerr == nil {
				_ = atomicWriteFile(path, raw)
			}
		} else {
			_ = os.Remove(path)
		}
		return fmt.Errorf("热重载失败，已回滚：%w", err)
	}
	return nil
}

// mergeBackends 按 name 合并请求与磁盘后端：请求里没给 token 时保留磁盘
// 原值（token_file/token_env 同理）；请求里没出现的磁盘后端视为删除。
func mergeBackends(disk []client.Backend, req []settingsBackendIn) ([]client.Backend, error) {
	byName := map[string]client.Backend{}
	for _, b := range disk {
		byName[b.Name] = b
	}
	seen := map[string]bool{}
	out := make([]client.Backend, 0, len(req))
	for _, rb := range req {
		name := strings.TrimSpace(rb.Name)
		if name == "" {
			return nil, fmt.Errorf("后端缺少 name")
		}
		if seen[name] {
			return nil, fmt.Errorf("后端名重复：%q", name)
		}
		seen[name] = true
		nb, ok := byName[name]
		if !ok {
			nb = client.Backend{}
		}
		nb.Name = name
		nb.URL = rb.URL
		nb.Priority = rb.Priority
		nb.MaxConcurrent = rb.MaxConcurrent
		nb.Local = rb.Local
		nb.Kind = rb.Kind
		nb.Session = rb.Session
		nb.Exec = rb.Exec
		if rb.Agents != nil {
			nb.Agents = rb.Agents
		}
		if rb.Token != "" {
			nb.Token = rb.Token
		}
		if rb.TokenFile != "" {
			nb.TokenFile = rb.TokenFile
		}
		if rb.TokenEnv != "" {
			nb.TokenEnv = rb.TokenEnv
		}
		out = append(out, nb)
	}
	return out, nil
}

// backupFile 把现有文件复制成 path.bak-<时间戳>（仓库已有 .bak-* 人工备份先例）。
// 文件不存在时返回空串、无错误（无物可备）。
func backupFile(path string) (string, error) {
	raw, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	stamp := time.Now().Format("20060102-150405")
	bak := path + ".bak-" + stamp
	for i := 1; ; i++ {
		if _, err := os.Stat(bak); os.IsNotExist(err) {
			break
		}
		bak = path + ".bak-" + stamp + "-" + strconv.Itoa(i)
	}
	if err := os.WriteFile(bak, raw, 0o600); err != nil {
		return "", err
	}
	return bak, nil
}

// atomicWriteFile 原子写文件：临时文件 + rename，0600。
func atomicWriteFile(path string, raw []byte) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	f, err := os.CreateTemp(dir, ".settings-*")
	if err != nil {
		return err
	}
	name := f.Name()
	defer os.Remove(name)
	if err := f.Chmod(0o600); err != nil {
		f.Close()
		return err
	}
	if _, err := f.Write(raw); err != nil {
		f.Close()
		return err
	}
	if err := f.Sync(); err != nil {
		f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	return os.Rename(name, path)
}
