// Package sessionfile 定位 pi 的会话文件，并在控制面与执行端之间搬运。
//
// pi 的会话是按 cwd 编码目录存放的 JSONL：
//
//	~/.pi/agent/sessions/--<encoded-cwd>--/<timestamp>_<session-id>.jsonl
//
// bridge 的执行端 HOME 固定为 /tmp，cwd 又可能经 path_map 映射，所以同一个
// 会话在控制面和执行端的路径通常不同。pi-acp 之后恢复会话时仍会把执行端
// 路径（或控制面路径）原样传给 --session；如果该路径在执行端不存在，pi 会
// 新建一个只有 header 的空会话，表现就是「当前会话暂无消息」。
//
// 本包只负责路径/header 计算与本地读写，网络同步由 cmd/bridge/shim.go 完成。
package sessionfile

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

// remoteSessionsRoot 是执行端 pi 的 sessions 目录。
// server.buildEnv 固定 HOME=/tmp，因此它不随后端变化。
const remoteSessionsRoot = "/tmp/.pi/agent/sessions"

// RemoteSessionsRoot 返回执行端的 sessions 根目录。
// BRIDGE_REMOTE_SESSION_DIR 主要给测试和自定义 HOME 的部署使用。
func RemoteSessionsRoot() string {
	if v := strings.TrimSpace(os.Getenv("BRIDGE_REMOTE_SESSION_DIR")); v != "" {
		return absFrom(v, "")
	}
	return remoteSessionsRoot
}

// Kind 描述命令行里与会话恢复有关的参数形态。
type Kind int

const (
	KindNew Kind = iota
	KindPath
	KindID
	KindSessionID
	KindContinue
	KindResume
	KindFork
	KindNone
)

// Plan 是一次会话启动对应的本地/远端同步计划。
type Plan struct {
	Kind       Kind
	LocalPath  string // 已知的本地会话文件；可能尚不存在
	LocalDir   string // KindNew 时新会话应该落到的本地目录
	Original   string // 原始 --session/--session-id 参数值
	ExpectedID string // 本地文件 header 里的会话 ID，用于防止空文件覆盖
	HasLocal   bool
}

// Resolve 解析 pi 参数，找出本次启动应恢复的本地会话文件。
//
// cwd 是控制面传给 bridge 的工作目录。args 不含 argv[0]。
func Resolve(args []string, cwd string) (Plan, bool) {
	sessionDir := ""
	for i := 0; i < len(args); i++ {
		if v, _, ok := flagValue(args, i, "--session-dir"); ok {
			if v == "" {
				v = filepath.Join(cwd, ".pi", "sessions")
			}
			sessionDir = absFrom(v, cwd)
			continue
		}
		if args[i] == "--no-session" {
			return Plan{Kind: KindNone}, false
		}
	}

	// --session 优先于 --session-id/--continue：后两者在 pi 里会被 session 覆盖。
	for i := 0; i < len(args); i++ {
		v, _, ok := flagValue(args, i, "--session")
		if !ok {
			continue
		}
		p := Plan{Kind: KindPath, Original: v}
		if isPathLike(v) {
			candidate := absFrom(v, cwd)
			p.LocalPath = candidate
			if st, err := os.Stat(candidate); err == nil && !st.IsDir() {
				p.HasLocal = true
				p.ExpectedID = HeaderID(mustRead(candidate))
			} else if found := FindByBasename(filepath.Base(candidate), sessionDir); found != "" {
				// 执行端路径在控制面不存在，但之前拉取过同名文件。
				p.LocalPath = found
				p.HasLocal = true
				p.ExpectedID = HeaderID(mustRead(found))
			} else if sessionDir == "" && isRemoteSessionPath(candidate) {
				// pi-acp 把执行端路径原样存进 session-map.json。控制面
				// 不应把拉回的副本丢在 /tmp，否则 listSessions 看不到。
				p.LocalPath = filepath.Join(DefaultDir(cwd), filepath.Base(candidate))
			}
		} else {
			// --session 也接受裸 session id。
			p.Kind = KindID
			if found := FindByID(v, cwd, sessionDir, true); found != "" {
				p.LocalPath = found
				p.HasLocal = true
				p.ExpectedID = HeaderID(mustRead(found))
			}
		}
		return p, true
	}

	for i := 0; i < len(args); i++ {
		v, _, ok := flagValue(args, i, "--session-id")
		if !ok {
			continue
		}
		p := Plan{Kind: KindSessionID, Original: v}
		if found := FindByID(v, cwd, sessionDir, false); found != "" {
			p.LocalPath = found
			p.HasLocal = true
			p.ExpectedID = HeaderID(mustRead(found))
		}
		return p, true
	}

	for i := 0; i < len(args); i++ {
		switch args[i] {
		case "--continue":
			p := Plan{Kind: KindContinue}
			if found := LatestSession(cwd, sessionDir); found != "" {
				p.LocalPath = found
				p.HasLocal = true
				p.ExpectedID = HeaderID(mustRead(found))
			}
			return p, true
		case "--resume":
			return Plan{Kind: KindResume}, true
		}
		// --fork 单独处理，避免把 --fork 后面的 id 当成 --session。
		if v, _, ok := flagValue(args, i, "--fork"); ok {
			p := Plan{Kind: KindFork, Original: v}
			if v != "" {
				if found := FindByID(v, cwd, sessionDir, true); found != "" {
					p.LocalPath = found
					p.HasLocal = true
					p.ExpectedID = HeaderID(mustRead(found))
				}
			}
			return p, true
		}
	}

	return Plan{Kind: KindNew, LocalDir: sessionDirForNew(cwd, sessionDir)}, true
}

// Active 表示该会话需要做文件同步。
func (p Plan) Active() bool {
	switch p.Kind {
	case KindPath, KindID, KindSessionID, KindContinue, KindNew:
		return true
	}
	return false
}

// New 表示执行端会自行创建会话文件，启动前不需要指定远端路径。
func (p Plan) New() bool { return p.Kind == KindNew }

// RemotePath 返回给定执行端 cwd 下该会话应使用的远端路径。
// 返回空表示无法推导（例如裸 session id 且本地没有文件）。
func (p Plan) RemotePath(remoteCwd string) string {
	base := ""
	switch {
	case p.LocalPath != "":
		base = filepath.Base(p.LocalPath)
	case p.Kind == KindPath && p.Original != "" && isPathLike(p.Original):
		base = filepath.Base(strings.TrimRight(p.Original, `/\`))
	}
	if base == "" || base == "." || base == string(filepath.Separator) {
		return ""
	}
	return filepath.Join(RemoteSessionsRoot(), EncodeCwd(remoteCwd), base)
}

// RemoteArgv 复制一份参数，并把会话恢复参数改写成显式远端路径。
//
// pi-acp 只在启动时传一次 --session，恢复路径可能来自另一个后端。改写成
// 统一路径后，执行端不会再去全局 sessions 目录里猜测/新建。
func (p Plan) RemoteArgv(args []string, remotePath string) []string {
	out := append([]string(nil), args...)
	if remotePath == "" {
		return out
	}
	switch p.Kind {
	case KindPath, KindID, KindSessionID, KindContinue:
	default:
		return out
	}
	// 移除所有会话选择参数；其余参数（--model/--session-dir 等）保持原样。
	cleaned := make([]string, 0, len(out)+2)
	for i := 0; i < len(out); i++ {
		a := out[i]
		if a == "--session" || a == "--session-id" || a == "--continue" {
			if a != "--continue" && i+1 < len(out) {
				i++
			}
			continue
		}
		if strings.HasPrefix(a, "--session=") || strings.HasPrefix(a, "--session-id=") {
			continue
		}
		cleaned = append(cleaned, a)
	}
	return append(cleaned, "--session", remotePath)
}

// LocalTarget 返回从远端拉回后应写入的本地路径。
func (p Plan) LocalTarget(cwd, remotePath string) string {
	if p.LocalPath != "" {
		return p.LocalPath
	}
	dir := p.LocalDir
	if dir == "" {
		dir = DefaultDir(cwd)
	}
	return filepath.Join(dir, filepath.Base(remotePath))
}

// SessionsRoot 返回控制面 pi 的 sessions 根目录。尊重 pi 的环境变量/设置。
func SessionsRoot() string {
	if v := strings.TrimSpace(os.Getenv("PI_CODING_AGENT_SESSION_DIR")); v != "" {
		return absFrom(v, "")
	}
	agent := AgentDir()
	if v := sessionDirFromSettings(agent); v != "" {
		return absFrom(v, agent)
	}
	return filepath.Join(agent, "sessions")
}

// sessionDirFromSettings 复刻 pi-acp 读取 agentDir/settings.json 的逻辑。
func sessionDirFromSettings(agentDir string) string {
	raw, err := os.ReadFile(filepath.Join(agentDir, "settings.json"))
	if err != nil {
		return ""
	}
	var cfg struct {
		SessionDir string `json:"sessionDir"`
	}
	if json.Unmarshal(raw, &cfg) != nil {
		return ""
	}
	return strings.TrimSpace(cfg.SessionDir)
}

// AgentDir 返回控制面 pi 的 agent 目录。
func AgentDir() string {
	if v := strings.TrimSpace(os.Getenv("PI_CODING_AGENT_DIR")); v != "" {
		return absFrom(v, "")
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		return filepath.Join(home, ".pi", "agent")
	}
	return "/tmp/.pi/agent"
}

// DefaultDir 返回某个 cwd 对应的默认 sessions 子目录。
func DefaultDir(cwd string) string {
	return filepath.Join(SessionsRoot(), EncodeCwd(cwd))
}

func sessionDirForNew(cwd, override string) string {
	if override != "" {
		return override
	}
	return DefaultDir(cwd)
}

// EncodeCwd 复刻 pi 的 cwd -> sessions 目录名规则。
func EncodeCwd(cwd string) string {
	c := filepath.Clean(cwd)
	c = strings.TrimLeft(c, `/\`)
	r := strings.NewReplacer("/", "-", `\`, "-", ":", "-")
	return "--" + r.Replace(c) + "--"
}

// Header 是会话 JSONL 第一行的最小结构。
type Header struct {
	Type string `json:"type"`
	ID   string `json:"id"`
	Cwd  string `json:"cwd"`
}

// ReadHeader 解析第一行；不是合法 session header 时返回 false。
func ReadHeader(data []byte) (Header, bool) {
	line, _ := splitFirstLine(data)
	if len(line) == 0 {
		return Header{}, false
	}
	var h Header
	if err := json.Unmarshal(line, &h); err != nil || h.Type != "session" || h.ID == "" {
		return Header{}, false
	}
	return h, true
}

// HeaderID 返回会话 ID；不合法时返回空。
func HeaderID(data []byte) string {
	h, _ := ReadHeader(data)
	return h.ID
}

// RewriteHeaderCwd 把 session header 的 cwd 改成本地 cwd。
// 会话内容行原样保留（pi 的 JSONL 是追加写）。
func RewriteHeaderCwd(data []byte, cwd string) ([]byte, bool) {
	if _, ok := ReadHeader(data); !ok {
		return data, false
	}
	line, rest := splitFirstLine(data)
	var obj map[string]json.RawMessage
	if err := json.Unmarshal(line, &obj); err != nil {
		return data, false
	}
	raw, err := json.Marshal(cwd)
	if err != nil {
		return data, false
	}
	obj["cwd"] = raw
	newLine, err := json.Marshal(obj)
	if err != nil {
		return data, false
	}
	out := make([]byte, 0, len(newLine)+1+len(rest))
	out = append(out, newLine...)
	out = append(out, '\n')
	out = append(out, rest...)
	return out, true
}

// WriteLocal 原子写入本地会话文件。
func WriteLocal(path string, data []byte) error {
	if path == "" {
		return fmt.Errorf("empty session path")
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	f, err := os.CreateTemp(filepath.Dir(path), ".session-*")
	if err != nil {
		return err
	}
	tmp := f.Name()
	defer os.Remove(tmp)
	if err := f.Chmod(0o600); err != nil {
		f.Close()
		return err
	}
	if _, err := f.Write(data); err != nil {
		f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

// FindByID 在本地 sessions 里按 session id 查找文件。
// prefix=true 时兼容 pi 的 id 前缀匹配。
func FindByID(id, cwd, sessionDir string, prefix bool) string {
	if id == "" {
		return ""
	}
	var dirs []string
	if sessionDir != "" {
		dirs = append(dirs, sessionDir)
	} else {
		dirs = append(dirs, DefaultDir(cwd), SessionsRoot())
	}
	seen := map[string]bool{}
	for _, dir := range dirs {
		if dir == "" || seen[dir] {
			continue
		}
		seen[dir] = true
		if p := findInDir(dir, id, prefix); p != "" {
			return p
		}
	}
	if sessionDir == "" {
		return findInTree(SessionsRoot(), id, prefix)
	}
	return ""
}

// findInTree 在所有按 cwd 编码的子目录里找 session id。
func findInTree(root, id string, prefix bool) string {
	var exact, pref string
	filepath.WalkDir(root, func(p string, d os.DirEntry, err error) error {
		if err != nil || d.IsDir() || !strings.HasSuffix(d.Name(), ".jsonl") {
			return nil
		}
		hid := HeaderID(mustRead(p))
		if hid == id {
			exact = p
			return filepath.SkipAll
		}
		if prefix && pref == "" && strings.HasPrefix(hid, id) {
			pref = p
		}
		return nil
	})
	if exact != "" {
		return exact
	}
	return pref
}

func findInDir(dir, id string, prefix bool) string {
	ents, err := os.ReadDir(dir)
	if err != nil {
		return ""
	}
	// 先精确匹配，再前缀匹配，避免同一前缀下有多个文件时取到旧会话。
	var pref string
	for _, e := range ents {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".jsonl") {
			continue
		}
		p := filepath.Join(dir, e.Name())
		hid := HeaderID(mustRead(p))
		if hid == id {
			return p
		}
		if prefix && pref == "" && strings.HasPrefix(hid, id) {
			pref = p
		}
	}
	return pref
}

// FindByBasename 在本地 sessions 里按文件名查找（远端路径拉回后的兜底）。
func FindByBasename(base, sessionDir string) string {
	if base == "" {
		return ""
	}
	dirs := []string{SessionsRoot()}
	if sessionDir != "" {
		dirs = append([]string{sessionDir}, dirs...)
	}
	for _, dir := range dirs {
		p := filepath.Join(dir, base)
		if st, err := os.Stat(p); err == nil && !st.IsDir() {
			return p
		}
	}
	// 扫一层 subdir（按 cwd 编码的目录）。
	root := SessionsRoot()
	ents, err := os.ReadDir(root)
	if err != nil {
		return ""
	}
	for _, e := range ents {
		if !e.IsDir() {
			continue
		}
		p := filepath.Join(root, e.Name(), base)
		if st, err := os.Stat(p); err == nil && !st.IsDir() {
			return p
		}
	}
	return ""
}

// LatestSession 返回 cwd 下最新的会话文件。
func LatestSession(cwd, sessionDir string) string {
	dir := sessionDir
	if dir == "" {
		dir = DefaultDir(cwd)
	}
	ents, err := os.ReadDir(dir)
	if err != nil {
		return ""
	}
	type item struct {
		path string
		mod  int64
	}
	var items []item
	for _, e := range ents {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".jsonl") {
			continue
		}
		info, err := e.Info()
		if err != nil {
			continue
		}
		items = append(items, item{filepath.Join(dir, e.Name()), info.ModTime().UnixNano()})
	}
	sort.Slice(items, func(i, j int) bool { return items[i].mod > items[j].mod })
	if len(items) == 0 {
		return ""
	}
	return items[0].path
}

func flagValue(args []string, i int, name string) (string, int, bool) {
	a := args[i]
	if a == name && i+1 < len(args) {
		return args[i+1], i + 1, true
	}
	if strings.HasPrefix(a, name+"=") {
		return strings.TrimPrefix(a, name+"="), i, true
	}
	return "", 0, false
}

func isPathLike(v string) bool {
	return strings.ContainsAny(v, `/\`) || strings.HasSuffix(v, ".jsonl") || v == "." || v == ".."
}

func isRemoteSessionPath(p string) bool {
	root := filepath.Clean(RemoteSessionsRoot())
	p = filepath.Clean(p)
	return p == root || strings.HasPrefix(p, root+string(filepath.Separator))
}

func absFrom(v, base string) string {
	v = expandHome(v)
	if filepath.IsAbs(v) {
		return filepath.Clean(v)
	}
	if base == "" {
		if wd, err := os.Getwd(); err == nil {
			base = wd
		}
	}
	return filepath.Clean(filepath.Join(base, v))
}

func expandHome(v string) string {
	if v == "~" || strings.HasPrefix(v, "~/") {
		if home, err := os.UserHomeDir(); err == nil {
			if v == "~" {
				return home
			}
			return filepath.Join(home, v[2:])
		}
	}
	return v
}

func splitFirstLine(data []byte) (line, rest []byte) {
	if i := bytes.IndexByte(data, '\n'); i >= 0 {
		line = bytes.TrimSuffix(data[:i], []byte{'\r'})
		return line, data[i+1:]
	}
	return bytes.TrimSuffix(data, []byte{'\r'}), nil
}

func mustRead(path string) []byte {
	b, _ := os.ReadFile(path)
	return b
}

// Tracker 从 pi RPC 的 stdout 中提取 sessionFile。
//
// 新会话开始时控制面还不知道执行端会生成哪个文件名；pi 在 get_state
// 响应里会给出真实路径。这里只旁路观察，不修改转发给 pi-acp 的字节。
type Tracker struct {
	buf  []byte
	path string
	id   string
}

const maxTrackedLine = 8 << 20

// Observe 喂入一段 stdout 数据。
func (t *Tracker) Observe(p []byte) {
	t.buf = append(t.buf, p...)
	for {
		i := bytes.IndexByte(t.buf, '\n')
		if i < 0 {
			break
		}
		t.observeLine(t.buf[:i])
		t.buf = append(t.buf[:0], t.buf[i+1:]...)
	}
	if len(t.buf) > maxTrackedLine {
		t.buf = nil
	}
}

func (t *Tracker) observeLine(line []byte) {
	if !bytes.Contains(line, []byte(`"sessionFile"`)) &&
		!bytes.Contains(line, []byte(`"sessionId"`)) {
		return
	}
	var ev struct {
		Type string `json:"type"`
		Data struct {
			SessionID   string `json:"sessionId"`
			SessionFile string `json:"sessionFile"`
		} `json:"data"`
	}
	if err := json.Unmarshal(line, &ev); err != nil {
		return
	}
	if ev.Data.SessionFile != "" {
		t.path = ev.Data.SessionFile
	}
	if ev.Data.SessionID != "" {
		t.id = ev.Data.SessionID
	}
}

// Path 返回目前观察到的执行端会话文件路径。
func (t *Tracker) Path() string { return t.path }

// ID 返回目前观察到的会话 ID。
func (t *Tracker) ID() string { return t.id }
