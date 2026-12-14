package dash

import (
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/stickland1101/bridge/internal/enroll"
	"github.com/stickland1101/bridge/internal/executor"
)

// deviceEnrollMaxBody 限制兑换请求体大小：注册码是固定长度，不需要大 body。
const deviceEnrollMaxBody = 16 << 10

// handleEnrollGenerate 生成一次性注册码（管理员）。明文码只在本次响应出现。
func (c *Collector) handleEnrollGenerate(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if c.enroll == nil {
		writeJSONStatus(w, http.StatusNotFound, map[string]any{"ok": false, "error": "注册码功能未启用"})
		return
	}
	if !c.requireAdmin(w, r, "device.enroll.generate", "") {
		return
	}
	var req struct {
		Name          string   `json:"name"`
		Provider      string   `json:"provider"`
		Profile       string   `json:"profile"`
		Agents        []string `json:"agents"`
		MaxConcurrent int      `json:"max_concurrent"`
		Roots         []string `json:"roots"`
		TTLMinutes    int      `json:"ttl_minutes"`
	}
	if err := decodeJSONBody(w, r, &req, deviceEnrollMaxBody); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	p, err := enroll.ValidateParams(enroll.Params{
		Name: req.Name, Provider: req.Provider, Profile: req.Profile,
		Agents: req.Agents, MaxConcurrent: req.MaxConcurrent, Roots: req.Roots,
	})
	if err != nil {
		c.audit(r, "device.enroll.generate", req.Name, false, err.Error())
		writeJSONStatus(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	// 同名已接入：直接拒绝，避免生成一个必然在兑换时冲突的码。
	if c.policyExists(p.Name) || c.backendNameExists(p.Name) {
		c.audit(r, "device.enroll.generate", p.Name, false, "name exists")
		writeJSONStatus(w, http.StatusConflict, map[string]any{"ok": false, "error": "同名设备已存在", "name": p.Name})
		return
	}
	ttl := time.Duration(req.TTLMinutes) * time.Minute
	code, rec, err := c.enroll.Create(p, ttl, principalName(r))
	if err != nil {
		c.audit(r, "device.enroll.generate", p.Name, false, err.Error())
		writeJSONStatus(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": "生成注册码失败"})
		return
	}
	c.audit(r, "device.enroll.generate", p.Name, true, fmt.Sprintf("id=%s provider=%s profile=%s expires=%d", rec.ID, rec.Provider, rec.Profile, rec.ExpiresAt))
	base := c.enrollServerBase(r)
	writeJSON(w, map[string]any{
		"ok": true, "id": rec.ID, "code": code,
		"name": rec.Name, "provider": rec.Provider, "profile": rec.Profile,
		"agents": rec.Agents, "max_concurrent": rec.MaxConcurrent,
		"expires_at": rec.ExpiresAt,
		"commands":   enrollCommands(base, code, rec.Profile, rec.Name, c.cfg.EnrollDockerImage),
		"note":       "注册码只显示这一次；兑换后即失效。",
	})
}

// handleEnrollList 返回脱敏的注册码列表（管理员）。
func (c *Collector) handleEnrollList(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !c.requireAdmin(w, r, "device.enroll.list", "") {
		return
	}
	if c.enroll == nil {
		writeJSON(w, map[string]any{"ok": true, "codes": []any{}})
		return
	}
	type row struct {
		ID        string   `json:"id"`
		Name      string   `json:"name"`
		Provider  string   `json:"provider"`
		Profile   string   `json:"profile"`
		Agents    []string `json:"agents,omitempty"`
		CreatedAt int64    `json:"created_at"`
		ExpiresAt int64    `json:"expires_at"`
		UsedAt    int64    `json:"used_at,omitempty"`
		RevokedAt int64    `json:"revoked_at,omitempty"`
		State     string   `json:"state"`
	}
	codes := c.enroll.List()
	out := make([]row, 0, len(codes))
	for _, x := range codes {
		out = append(out, row{ID: x.ID, Name: x.Name, Provider: x.Provider, Profile: x.Profile,
			Agents: x.Agents, CreatedAt: x.CreatedAt, ExpiresAt: x.ExpiresAt,
			UsedAt: x.UsedAt, RevokedAt: x.RevokedAt, State: c.enroll.State(x)})
	}
	writeJSON(w, map[string]any{"ok": true, "codes": out})
}

// handleEnrollRevoke 撤销一个未使用的注册码（管理员）。
func (c *Collector) handleEnrollRevoke(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !c.requireAdmin(w, r, "device.enroll.revoke", "") {
		return
	}
	if c.enroll == nil {
		writeJSONStatus(w, http.StatusNotFound, map[string]any{"ok": false, "error": "注册码功能未启用"})
		return
	}
	var req struct {
		ID string `json:"id"`
	}
	if err := decodeJSONBody(w, r, &req, deviceEnrollMaxBody); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	if strings.TrimSpace(req.ID) == "" {
		writeJSONStatus(w, http.StatusBadRequest, map[string]any{"ok": false, "error": "缺少注册码 id"})
		return
	}
	if err := c.enroll.Revoke(req.ID); err != nil {
		c.audit(r, "device.enroll.revoke", req.ID, false, err.Error())
		writeJSONStatus(w, http.StatusNotFound, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	c.audit(r, "device.enroll.revoke", req.ID, true, "revoked")
	writeJSON(w, map[string]any{"ok": true})
}

// handleDeviceRedeem 是无鉴权的设备兑换入口（POST /api/device/enroll）。
// 只接受注册码，不接受任何管理员凭据；错误文案统一，不暴露设备是否存在。
func (c *Collector) handleDeviceRedeem(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if c.enroll == nil {
		writeJSONStatus(w, http.StatusNotFound, map[string]any{"ok": false, "error": "注册码功能未启用"})
		return
	}
	ip := deviceRemoteIP(r)
	if !c.enrollLimiter.Allow(ip) {
		c.audit(r, "device.enroll.redeem", "", false, "rate limited")
		writeJSONStatus(w, http.StatusTooManyRequests, map[string]any{"ok": false, "error": "请求过于频繁，稍后重试"})
		return
	}
	var req struct {
		Code string `json:"code"`
	}
	if err := decodeJSONBody(w, r, &req, deviceEnrollMaxBody); err != nil {
		// 不回显 body（可能含码）。
		http.Error(w, "invalid request", http.StatusBadRequest)
		return
	}
	rec, err := c.enroll.Claim(req.Code, ip)
	if err != nil {
		if err == enroll.ErrUsed {
			c.audit(r, "device.enroll.redeem", rec.Name, false, "code used")
			writeJSONStatus(w, http.StatusConflict, map[string]any{
				"ok": false, "already_enrolled": true, "name": rec.Name,
				"error": "注册码已使用；设备重跑命令无需重复兑换",
			})
			return
		}
		c.audit(r, "device.enroll.redeem", "", false, "rejected")
		writeJSONStatus(w, http.StatusForbidden, map[string]any{"ok": false, "error": enroll.ErrRejected.Error()})
		return
	}
	res, perr := c.provisionEnrolled(rec, ip)
	if perr != nil {
		c.enroll.Release(rec.ID)
		c.audit(r, "device.enroll.redeem", rec.Name, false, perr.Error())
		writeJSONStatus(w, http.StatusConflict, map[string]any{"ok": false, "error": perr.Error()})
		return
	}
	c.clearDeviceOp(rec.Name)
	c.audit(r, "device.enroll.redeem", rec.Name, true, fmt.Sprintf("provider=%s profile=%s", rec.Provider, rec.Profile))
	writeJSON(w, res)
}

// provisionEnrolled 是兑换后的控制面 onboard 等价动作：
// token(0600) → 策略文件 → backends/executors → 返回设备侧安装参数。
func (c *Collector) provisionEnrolled(rec enroll.Code, remote string) (map[string]any, error) {
	p := rec.Params()
	c.provisionMu.Lock()
	defer c.provisionMu.Unlock()

	dir := c.policyDir()
	if dir == "" {
		return nil, fmt.Errorf("执行端策略目录未配置")
	}
	if c.policyExists(p.Name) {
		return nil, fmt.Errorf("同名设备已存在")
	}
	if c.backendNameExists(p.Name) {
		return nil, fmt.Errorf("同名后端已存在")
	}
	tokenDir := c.enrollTokenDir()
	tokenFile := filepath.Join(tokenDir, p.Name+".token")
	if _, err := os.Stat(tokenFile); err == nil {
		return nil, fmt.Errorf("同名设备的 token 文件已存在")
	}
	relayHost := c.enrollRelayHost()
	existing, err := executor.LoadDir(dir)
	if err != nil {
		return nil, err
	}
	plan, err := executor.PlanOnboard(executor.OnboardOptions{
		Provider: p.Provider, Name: p.Name, RelayPort: executor.DefaultPlainRelayPort,
		TokenFile: tokenFile, RelayHost: relayHost,
		Roots: p.Roots, Agents: p.Agents, MaxConcurrent: p.MaxConcurrent,
		Bootstrap:   executor.Bootstrap{Profile: p.Profile},
		Provisioner: "dash-enroll", InstanceID: rec.ID,
	}, existing)
	if err != nil {
		return nil, err
	}
	pol := plan.Policy
	if err := executor.WriteTokenFile(tokenFile); err != nil {
		return nil, err
	}
	cleanup := func() {
		_ = os.Remove(tokenFile)
		_ = os.Remove(filepath.Join(dir, p.Name+".json"))
		_, _ = executor.DeregisterBackend(p.Name, c.executorOptions())
	}
	if err := executor.WritePolicyFile(dir, pol); err != nil {
		cleanup()
		return nil, err
	}
	if _, err := executor.Apply([]executor.Policy{pol}, c.executorOptions()); err != nil {
		cleanup()
		return nil, err
	}
	raw, err := os.ReadFile(tokenFile)
	if err != nil {
		cleanup()
		return nil, err
	}
	token := strings.TrimSpace(string(raw))
	if token == "" {
		cleanup()
		return nil, fmt.Errorf("token 文件为空")
	}
	base := strings.TrimRight(c.cfg.EnrollServerURL, "/")
	if base == "" {
		base = "https://" + relayHost
	}
	return map[string]any{
		"ok": true, "name": pol.Name, "provider": pol.Provider, "profile": p.Profile,
		"agents": pol.Agents, "max_concurrent": pol.MaxConcurrent, "roots": pol.Roots,
		"token": token, "token_file": tokenFile,
		"register_path": pol.RegisterPath(), "connect_url": pol.Tunnel,
		"backend_url": pol.EffectiveBackendURL(), "server": base,
		"relay_host": relayHost,
	}, nil
}

func (c *Collector) policyDir() string {
	if c.cfg.ExecutorPolicyDir != "" {
		return c.cfg.ExecutorPolicyDir
	}
	return executor.DefaultDir()
}

func (c *Collector) enrollTokenDir() string {
	if c.cfg.EnrollTokenDir != "" {
		return c.cfg.EnrollTokenDir
	}
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		home = "/root"
	}
	return filepath.Join(home, ".config", "bridge")
}

func (c *Collector) policyExists(name string) bool {
	if name == "" {
		return false
	}
	_, err := os.Stat(filepath.Join(c.policyDir(), name+".json"))
	return err == nil
}

func (c *Collector) backendNameExists(name string) bool {
	if c.rt == nil || name == "" {
		return false
	}
	for _, b := range c.rt.Config().Backends {
		if strings.EqualFold(strings.TrimSpace(b.Name), name) {
			return true
		}
	}
	return false
}

func (c *Collector) executorOptions() executor.Options {
	return executor.Options{BackendsPath: c.cfg.BackendsPath, SchedPath: c.cfg.SchedPolicyPath, StatePath: c.cfg.ExecutorsPath}
}

func (c *Collector) enrollRelayHost() string {
	if c.cfg.EnrollRelayHost != "" {
		return c.cfg.EnrollRelayHost
	}
	if u, err := url.Parse(c.cfg.EnrollServerURL); err == nil && u.Hostname() != "" {
		return u.Hostname()
	}
	return "code.stickland.top"
}

func (c *Collector) enrollServerBase(r *http.Request) string {
	if v := strings.TrimRight(c.cfg.EnrollServerURL, "/"); v != "" {
		return v
	}
	scheme := "https"
	if r.TLS == nil && !strings.EqualFold(r.Header.Get("X-Forwarded-Proto"), "https") {
		scheme = "http"
	}
	host := r.Host
	if host == "" {
		return ""
	}
	return scheme + "://" + host
}

func principalName(r *http.Request) string {
	if p := principalFrom(r); p != nil {
		return p.User
	}
	return ""
}

func deviceRemoteIP(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err == nil && net.ParseIP(host) != nil && net.ParseIP(host).IsLoopback() {
		// 反向代理场景：nginx 在回环上透传 X-Real-IP。这个头只用于限速，
		// 不参与鉴权；dash 只监听回环，外部无法直连伪造。
		if v := strings.TrimSpace(r.Header.Get("X-Real-IP")); v != "" && net.ParseIP(v) != nil {
			return v
		}
	}
	if err == nil {
		return host
	}
	return r.RemoteAddr
}

func decodeJSONBody(w http.ResponseWriter, r *http.Request, v any, max int64) error {
	r.Body = http.MaxBytesReader(w, r.Body, max)
	return json.NewDecoder(r.Body).Decode(v)
}

// enrollCommands 生成三个部署形态的设备侧命令。码只出现在返回给管理员的
// 一次性视图里；命令文本不落盘、不进审计。
func enrollCommands(base, code, profile, name, dockerImage string) []map[string]string {
	base = strings.TrimRight(base, "/")
	if base == "" {
		base = "https://code.stickland.top"
	}
	shell := "sudo env BRIDGE_ENROLL_CODE=" + shellQuote(code) + " BRIDGE_ENROLL_SERVER=" + shellQuote(base) + " bridge enroll -force"
	note := "需 bridge 二进制在 PATH；token 与 env 由 enroll 以 0600 写入设备；已有旧 token 会备份为 .bak。"
	if profile == enroll.ProfileDocker {
		note = "当前码绑定 docker profile：enroll 会写 compose/env 文件；容器启动命令在输出里。"
	}
	container := "bridge-" + name
	docker := "docker run -d --name " + shellQuote(container) + " --restart unless-stopped --network host -v /work:/work" +
		" -e BRIDGE_ENROLL_IN_CONTAINER=1 -e BRIDGE_ENROLL_CODE=" + shellQuote(code) +
		" -e BRIDGE_ENROLL_SERVER=" + shellQuote(base) + " " + shellQuote(dockerImageFor(dockerImage)) + " bridge enroll"
	return []map[string]string{
		{"id": "linux", "label": "Linux", "command": shell, "note": note},
		{"id": "wsl2", "label": "WSL2", "command": shell, "note": "Windows 请用 WSL2（需启用 systemd）或 Docker；不要在 PowerShell 直接执行。"},
		{"id": "docker", "label": "Docker", "command": docker, "note": "容器内直接运行 serve（profile 只影响 Linux/WSL2 安装方式）；查看日志：docker logs -f " + container + "；容器已存在时先确认再 docker rm -f " + container},
	}
}

func dockerImageFor(img string) string {
	if strings.TrimSpace(img) == "" {
		return "bridge-executor:latest"
	}
	return strings.TrimSpace(img)
}

func shellQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}
