package sched

import (
	"fmt"
	"log"
	"math"
	"os"
	"sort"
	"strconv"
	"strings"
)

// 动态执行端路由（DYNAMIC-EXECUTOR-ROUTING）。
//
// routing.order / priority 只是**权重输入**，不是候选集白名单：候选集来自
// 当前真实接入的执行端（backends.json 列出、健康探测在线），新执行端接入
// 自动进入候选，下线自动退出，无需改 order。打分只使用执行端自报或控制面
// 已有的实测字段；缺字段标 UNKNOWN 并小幅降权，绝不排除、也不猜数字。
//
// 开关：RoutingPolicy.Dynamic（默认 false）或环境变量
// BRIDGE_ROUTING_DYNAMIC=1/0（显式覆盖，用于灰度与逃生）。关闭时调用方走
// 完全旧的 order/priority 逻辑，行为逐字不变。

// 动态输入来源类型。
const (
	DynamicSourceResident  = "resident"
	DynamicSourceColab     = "colab"
	DynamicSourceKaggle    = "kaggle"
	DynamicSourceInstaBox  = "instabox"
	DynamicSourceLocal     = "local"
	DynamicSourceUnknown   = "unknown"
	DynamicUnknownValueS   = "UNKNOWN"
	dynamicUnknownPenalty  = 0.10
	dynamicUnknownMaxPenal = 3
)

// cgroupBudget 是 sched 候选用 cgroup 余量：与 router.cgroupHeadroom 同口径，
// 未知（旧执行端未报 cgroup 或一个限制都没设）返回 0，表示“没有约束”。
func cgroupBudget(c Candidate) int64 {
	if !c.CgroupKnown {
		return 0
	}
	var limit int64
	switch {
	case c.MemHighMB > 0:
		limit = c.MemHighMB
	case c.MemMaxMB > 0:
		limit = c.MemMaxMB
	default:
		return 0
	}
	v := limit - c.MemWorkingMB
	if v < 0 {
		v = 0
	}
	return v
}

// DynamicSource 把执行端 kind/runtime kind 归一成来源类型：
// 常驻机器（云服务器/云电脑）是 resident，Colab/Kaggle/ModelScope 是租约。
func DynamicSource(kind, runtimeKind string) string {
	k := strings.ToLower(strings.TrimSpace(kind))
	if k == "" || k == "leased" {
		k = strings.ToLower(strings.TrimSpace(runtimeKind))
	}
	switch k {
	case "colab", "kaggle", "modelscope", DynamicSourceInstaBox:
		return k
	case "", "resident", "plain":
		return DynamicSourceResident
	default:
		return k
	}
}

// IsLeasedDynamicSource 报告来源是否是带 TTL 的租约执行端。
func IsLeasedDynamicSource(source string) bool {
	switch strings.ToLower(strings.TrimSpace(source)) {
	case "colab", "kaggle", "modelscope", DynamicSourceInstaBox:
		return true
	}
	return false
}

// 来源权重是策略先验，不是实测资源：云服务器/云电脑（resident）3、
// Kaggle 2、Colab 1、local -1。负数权重表示兜底来源，不进入真实远端
// 派发（调用方用 DynamicDispatchable 过滤，最后一台兜底除外）。
// 未列出的来源不猜数字：权重 0，并在决策行标 source_weight UNKNOWN。
const (
	DynamicWeightResident = 3
	DynamicWeightKaggle   = 2
	DynamicWeightColab    = 1
	DynamicWeightLocal    = -1
)

// DynamicSourceWeight 返回来源权重。local 优先于 source（本机永远是 -1）；
// cloud/cloud-pc/cloud-srv 是云常驻机器的历史拼写，与 resident 同权。
func DynamicSourceWeight(source string, local bool) int {
	if local {
		return DynamicWeightLocal
	}
	switch strings.ToLower(strings.TrimSpace(source)) {
	case DynamicSourceResident, "cloud", "cloud-pc", "cloud-srv", "cloud_server", "cloud_pc":
		return DynamicWeightResident
	case "kaggle":
		return DynamicWeightKaggle
	case DynamicSourceColab:
		return DynamicWeightColab
	}
	return 0
}

// 执行端 canary 状态。未登记（空串）等同 pass，保持旧配置零回归；
// pending/fail 与未知值一律拒绝（fail-closed），只有显式 pass 才放行。
const (
	CanaryStatePass    = "pass"
	CanaryStatePending = "pending"
	CanaryStateFail    = "fail"
)

// CanaryAllows 报告该状态的执行端能否进入候选集。空串/ pass / passed
// 放行；pending / fail / failed 与未知值拒绝。
func CanaryAllows(state string) bool {
	switch strings.ToLower(strings.TrimSpace(state)) {
	case "", CanaryStatePass, "passed":
		return true
	}
	return false
}

// DynamicInput 是一台执行端在一次选路时的可解释输入快照。
// 零值字段代表“控制面/执行端没报”，打分时标 UNKNOWN，不当成 0 资源。
type DynamicInput struct {
	Index int // 调用方下标，排序后原样带回，便于把决策映射回原候选
	Name  string
	// Source 是 resident / colab / kaggle / modelscope / local / 其它。
	Source string
	Local  bool

	// 配置输入：只作权重，不作白名单。
	Priority   int
	OrderIndex int // routing.order 中的位置；-1=未列出
	Wanted     bool

	// 资源：执行端实时自报。
	CPUCores   int
	MemTotalMB int64
	MemAvailMB int64
	// MemBudgetMB 是 cgroup 余量（有则与 MemAvailMB 取小）。
	MemBudgetMB  int64
	Load1        float64
	Sessions     int64
	MaxSessions  int
	FreeSessions int
	EstMB        int64

	// 稳定性。
	UptimeS         int
	LeaseRemainingS int64 // <0=未知/无常驻租约；>=0 是剩余秒数
	LeaseStartedAt  int64
	Draining        bool
	Failures        int
	CooldownUntil   int64   // unix 秒；0=无冷却
	SpawnSuccess    float64 // 0..1；<0=UNKNOWN

	// 能力。
	OS          string
	EnvTier     string
	AdapterFits bool
}

// DynamicDecision 是一台执行端的打分结果：总分 + 分项权重 + 输入摘要 +
// UNKNOWN/降权原因。Line 的输出是稳定 key=value 单行，便于日志检索与回放。
type DynamicDecision struct {
	Input DynamicInput
	// Now 是本次打分的 unix 秒，随决策行一起记录，回放时原样使用。
	Now int64

	Score      float64
	SourceW    float64
	Resource   float64
	Stability  float64
	Capability float64
	PriorityW  float64
	OrderW     float64
	WantW      float64
	UnknownPen float64

	Unknown    []string
	Downweight []string
	Why        []string
}

// DynamicLogf 是 sched 侧动态决策日志出口（decide 真路径的 DYN-ROUTE /
// DYN-APPLIED 真行）。默认 log.Printf 真打；测试可替换捕获。
var DynamicLogf = func(format string, a ...any) { log.Printf(format, a...) }

// DynamicPoolsNormalized 返回归一化单池名单：小写、去空、去重，并剔除
// local（本地永不入池、永不派发，写进名单也忽略）。
func (r RoutingPolicy) DynamicPoolsNormalized() []string {
	seen := map[string]bool{}
	var out []string
	for _, p := range r.DynamicPools {
		p = strings.ToLower(strings.TrimSpace(p))
		if p == "" || p == DynamicSourceLocal || seen[p] {
			continue
		}
		seen[p] = true
		out = append(out, p)
	}
	return out
}

// DynamicPoolApplied 报告该来源是否在单池 applied 名单内。名单为空表示
// 全池动态语义（由 DynamicEnabled 决定），这里返回 false；local 永 false。
func (r RoutingPolicy) DynamicPoolApplied(source string, local bool) bool {
	if local {
		return false
	}
	src := strings.ToLower(strings.TrimSpace(source))
	for _, p := range r.DynamicPoolsNormalized() {
		if p == src {
			return true
		}
	}
	return false
}

// DynamicEnabled 报告本次选路是否启用动态候选/打分。环境变量显式覆盖配置，
// 让灰度与逃生不需要改 sched.json：BRIDGE_ROUTING_DYNAMIC=0 立即回到旧逻辑。
// dynamic_pools 非空即单池 applied（implies enabled），配置一处真相。
func (r RoutingPolicy) DynamicEnabled() bool {
	if v, ok := os.LookupEnv("BRIDGE_ROUTING_DYNAMIC"); ok {
		switch strings.ToLower(strings.TrimSpace(v)) {
		case "0", "false", "off", "no":
			return false
		case "1", "true", "on", "yes":
			return true
		}
	}
	if len(r.DynamicPoolsNormalized()) > 0 {
		return true
	}
	return r.Dynamic != nil && *r.Dynamic
}

// DynamicApplied 是一次单池 applied 的结果：最终序、池成员决策与可 grep 的
// 汇总行。OldNames 是 legacy 序，NewNames 是 applied 后序；两者只在池成员
// 占据的位置上可能不同，非池候选位置逐字不变。
type DynamicApplied struct {
	Pools         []string
	OldNames      []string
	NewNames      []string
	Order         []int // 最终序对应的 DynamicInput.Index 序列
	PoolDecisions []DynamicDecision
	Selected      string
	Changed       bool
}

// Line 输出 DYN-APPLIED 汇总真行：一条 grep 证明单池已 applied、选中谁、
// 旧序与新序差在哪。池成员逐台分数在各自 DYN-ROUTE 行。
func (a DynamicApplied) Line() string {
	return fmt.Sprintf("DYN-APPLIED pools=[%s] selected=%s old=[%s] new=[%s] changed=%t reason=single-pool-dynamic-score fixed-order-disabled-for-pool",
		strings.Join(a.Pools, ","), a.Selected,
		strings.Join(a.OldNames, ","), strings.Join(a.NewNames, ","), a.Changed)
}

// LogApplied 把池成员 DYN-ROUTE 行与 DYN-APPLIED 汇总行打到 logf。
func (a DynamicApplied) LogApplied(logf func(string, ...any)) {
	for _, d := range a.PoolDecisions {
		logf("%s", d.Line())
	}
	logf("%s", a.Line())
}

// ApplyDynamicPools 对 legacy 序做单池 applied：池成员（source∈pools 且非
// local）按动态打分重排后回填其在 legacy 序中占据的位置；非池候选位置与
// 相对序逐字不变。UNKNOWN 只降权不排除；池成员不因负权重被删（local 已
// 在入池判定处剔除）。pools 为空时不做任何重排（全池语义走 RankDynamic）。
func ApplyDynamicPools(legacy []DynamicInput, pools []string, now int64) DynamicApplied {
	rp := RoutingPolicy{DynamicPools: pools}
	norm := rp.DynamicPoolsNormalized()
	a := DynamicApplied{Pools: norm}
	for _, in := range legacy {
		a.OldNames = append(a.OldNames, in.Name)
	}
	var members []DynamicInput
	for _, in := range legacy {
		if rp.DynamicPoolApplied(in.Source, in.Local) {
			members = append(members, in)
		}
	}
	a.PoolDecisions = RankDynamic(members, now)
	ranked := make([]DynamicInput, 0, len(a.PoolDecisions))
	for _, d := range a.PoolDecisions {
		ranked = append(ranked, d.Input)
	}
	next := 0
	for _, in := range legacy {
		final := in
		if rp.DynamicPoolApplied(in.Source, in.Local) && next < len(ranked) {
			final = ranked[next]
			next++
		}
		a.NewNames = append(a.NewNames, final.Name)
		a.Order = append(a.Order, final.Index)
	}
	if len(a.NewNames) > 0 {
		a.Selected = a.NewNames[0]
	}
	a.Changed = strings.Join(a.OldNames, ",") != strings.Join(a.NewNames, ",")
	return a
}

// RankDynamic 对全部候选打分并降序排列。它不做准入/排除：调用方先过健康、
// 槽位、内存、路径等硬门，这里只在可用候选之间排序。
func RankDynamic(inputs []DynamicInput, now int64) []DynamicDecision {
	out := make([]DynamicDecision, 0, len(inputs))
	for _, in := range inputs {
		out = append(out, scoreDynamic(in, now))
	}
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].Score != out[j].Score {
			return out[i].Score > out[j].Score
		}
		return out[i].Input.Index < out[j].Input.Index
	})
	return out
}

func scoreDynamic(in DynamicInput, now int64) DynamicDecision {
	d := DynamicDecision{Input: in}
	unknown := func(field string) { d.Unknown = append(d.Unknown, field) }
	down := func(reason string) { d.Downweight = append(d.Downweight, reason) }
	why := func(format string, a ...any) { d.Why = append(d.Why, fmt.Sprintf(format, a...)) }

	// 资源：内存余量（有 EstMB 时按“能装几个”，否则按 GiB 规模）；
	// cgroup 余量有值时与宿主余量取小。CPU 只作小权重，负载是惩罚。
	memAvail := in.MemAvailMB
	if in.MemBudgetMB > 0 && (memAvail <= 0 || in.MemBudgetMB < memAvail) {
		memAvail = in.MemBudgetMB
	}
	switch {
	case memAvail > 0 && in.EstMB > 0:
		d.Resource += math.Min(4, float64(memAvail)/float64(in.EstMB))
		why("mem=%dMB/est=%dMB", memAvail, in.EstMB)
	case memAvail > 0:
		d.Resource += math.Min(4, float64(memAvail)/1024)
		why("mem_avail=%dMB", memAvail)
	default:
		unknown("mem_avail")
	}
	if in.CPUCores > 0 {
		d.Resource += math.Min(3, float64(in.CPUCores)) * 0.25
		why("cpu=%d", in.CPUCores)
	} else {
		unknown("cpu")
	}
	if in.CPUCores > 0 && in.Load1 >= 0 {
		d.Resource -= math.Min(2, in.Load1/float64(in.CPUCores))
		why("load1=%.2f", in.Load1)
	} else if in.Load1 > 0 {
		unknown("load1")
	}
	switch {
	case in.MaxSessions > 0:
		idle := 1 - float64(in.Sessions)/float64(in.MaxSessions)
		d.Resource += 2 * idle
		why("sessions=%d/%d", in.Sessions, in.MaxSessions)
	case in.FreeSessions > 0:
		d.Resource += math.Min(2, float64(in.FreeSessions)/4)
		why("free_sessions=%d", in.FreeSessions)
	default:
		// 0=不限：没有上限字段不代表满载，标 UNKNOWN，不设固定帽。
		unknown("slots")
	}

	// 稳定性：常驻机器天然更稳；租约看剩余寿命与排空；失败/冷却来自实测。
	switch {
	case in.Local:
		d.Stability += 1.0
		why("local")
	case in.Source == DynamicSourceResident:
		d.Stability += 2.5
		why("resident")
	case IsLeasedDynamicSource(in.Source):
		if in.Draining {
			d.Stability -= 6
			down("lease_draining")
		}
		switch {
		case in.LeaseRemainingS < 0:
			unknown("lease_remaining")
		case in.LeaseRemainingS < 900:
			d.Stability -= 4
			down("lease_near_expiry")
			why("lease_remaining=%ds", in.LeaseRemainingS)
		case in.LeaseRemainingS < 3600:
			d.Stability -= 1
			down("lease_short")
			why("lease_remaining=%ds", in.LeaseRemainingS)
		default:
			d.Stability += 0.5
			why("lease_remaining=%ds", in.LeaseRemainingS)
		}
	default:
		unknown("source")
	}
	if in.UptimeS > 0 {
		d.Stability += math.Min(1.5, float64(in.UptimeS)/7200)
		why("uptime=%ds", in.UptimeS)
	} else {
		unknown("uptime")
	}
	if in.Failures > 0 {
		d.Stability -= math.Min(3, float64(in.Failures))
		down("recent_failures")
		why("failures=%d", in.Failures)
	}
	if in.CooldownUntil > now {
		d.Stability -= 3
		down("cooldown")
		why("cooldown_until=%d", in.CooldownUntil)
	}
	if in.SpawnSuccess >= 0 {
		d.Stability += (in.SpawnSuccess - 0.5) * 2
		why("spawn_success=%.2f", in.SpawnSuccess)
	} else {
		unknown("spawn_success")
	}

	// 来源权重：cloud/resident 3、Kaggle 2、Colab 1、local -1。负数只降序，
	// 是否真的派发由调用方按 DynamicDispatchable 决定（兜底保留最后一台）。
	d.SourceW = float64(DynamicSourceWeight(in.Source, in.Local))
	if d.SourceW != 0 {
		why("source_weight=%.0f", d.SourceW)
	} else {
		unknown("source_weight")
	}

	// 能力：路径/OS 硬门在调用方做；这里只给未知字段一个小降权。
	switch {
	case strings.TrimSpace(in.OS) != "":
		d.Capability += 0.1
		why("os=%s", in.OS)
	default:
		unknown("os")
	}
	if !in.AdapterFits {
		d.Capability -= 0.2
		down("adapter_path_unverified")
	}

	// 配置只作权重：priority 千分位、order 每档 -0.05、显式 want +0.35。
	d.PriorityW = float64(in.Priority) / 1000
	if in.OrderIndex >= 0 {
		d.OrderW = -0.05 * float64(in.OrderIndex)
		why("order_index=%d", in.OrderIndex)
	}
	if in.Wanted {
		d.WantW = 0.35
		why("wanted")
	}

	n := len(d.Unknown)
	if n > dynamicUnknownMaxPenal {
		n = dynamicUnknownMaxPenal
	}
	d.UnknownPen = -dynamicUnknownPenalty * float64(n)
	d.Now = now
	d.Score = d.SourceW + d.Resource + d.Stability + d.Capability + d.PriorityW + d.OrderW + d.WantW + d.UnknownPen
	return d
}

// Line 输出可解释决策行。UNKNOWN 字段与降权原因都显式列出，禁止把未知当 0。
func (d DynamicDecision) Line() string {
	in := d.Input
	src := in.Source
	if src == "" {
		src = DynamicSourceUnknown
	}
	lease := DynamicUnknownValueS
	if in.LeaseRemainingS >= 0 {
		lease = fmt.Sprintf("%ds", in.LeaseRemainingS)
	}
	spawn := DynamicUnknownValueS
	if in.SpawnSuccess >= 0 {
		spawn = fmt.Sprintf("%.2f", in.SpawnSuccess)
	}
	slots := fmt.Sprintf("%d/%d", in.Sessions, in.MaxSessions)
	if in.MaxSessions <= 0 {
		// 0=不限，不能把 0 显示成“0 个上限”。
		slots = fmt.Sprintf("%d/∞", in.Sessions)
	}
	unknown := "-"
	if len(d.Unknown) > 0 {
		unknown = strings.Join(d.Unknown, ",")
	}
	down := "-"
	if len(d.Downweight) > 0 {
		down = strings.Join(d.Downweight, ",")
	}
	return fmt.Sprintf("DYN-ROUTE candidate=%s source=%s now=%d score=%.3f source_weight=%.0f dispatch=%t resource=%.3f stability=%.3f capability=%.3f priority=%.3f order=%.3f want=%.3f unknown_penalty=%.3f inputs=[cpu=%d mem_total=%dMB mem_avail=%dMB mem_budget=%dMB load1=%.2f sessions=%s free_sessions=%d uptime=%ds lease_remaining=%s failures=%d cooldown_until=%d spawn_success=%s os=%q local=%t priority_raw=%d order_index=%d wanted=%t est_mb=%d draining=%t adapter_fits=%t] unknown=[%s] downweight=[%s]",
		in.Name, src, d.Now, d.Score, d.SourceW, d.Dispatchable(), d.Resource, d.Stability, d.Capability, d.PriorityW, d.OrderW, d.WantW, d.UnknownPen,
		in.CPUCores, in.MemTotalMB, in.MemAvailMB, in.MemBudgetMB, in.Load1, slots,
		in.FreeSessions, in.UptimeS, lease, in.Failures, in.CooldownUntil, spawn,
		in.OS, in.Local, in.Priority, in.OrderIndex, in.Wanted, in.EstMB, in.Draining, in.AdapterFits,
		unknown, down)
}

// DynamicNames 返回决策顺序里的候选名（测试/日志用）。
func DynamicNames(ds []DynamicDecision) []string {
	out := make([]string, 0, len(ds))
	for _, d := range ds {
		out = append(out, d.Input.Name)
	}
	return out
}

// Dispatchable 报告该来源是否允许真实远端派发：负数来源权重（local）只能
// 兜底，不能占远端候选。
func (d DynamicDecision) Dispatchable() bool { return d.SourceW >= 0 }

// DynamicDispatchable 过滤掉负数来源权重的候选；若过滤后一台不剩，保留
// 原顺序作为兜底（local 仍是最后落点），绝不把唯一执行端删掉。
func DynamicDispatchable(ds []DynamicDecision) []DynamicDecision {
	out := make([]DynamicDecision, 0, len(ds))
	for _, d := range ds {
		if d.Dispatchable() {
			out = append(out, d)
		}
	}
	if len(out) == 0 {
		return ds
	}
	return out
}

// parseDynamicKV 把决策行拆成 key=value。方括号只是分组，先当空格；
// 值支持带引号的字符串（os="windows"）与普通 token。
func parseDynamicKV(line string) map[string]string {
	line = strings.NewReplacer("[", " ", "]", " ").Replace(line)
	out := map[string]string{}
	for _, tok := range strings.Fields(line) {
		k, v, ok := strings.Cut(tok, "=")
		if !ok || k == "" {
			continue
		}
		if _, exists := out[k]; !exists {
			out[k] = v
		}
	}
	return out
}

func dynamicKVInt(m map[string]string, key string) (int, error) {
	raw, ok := m[key]
	if !ok {
		return 0, fmt.Errorf("缺少字段 %s", key)
	}
	v, err := strconv.Atoi(raw)
	if err != nil {
		return 0, fmt.Errorf("字段 %s=%q 不是整数: %w", key, raw, err)
	}
	return v, nil
}

func dynamicKVInt64(m map[string]string, key string) (int64, error) {
	v, err := dynamicKVInt(m, key)
	return int64(v), err
}

func dynamicKVFloat(m map[string]string, key string) (float64, error) {
	raw, ok := m[key]
	if !ok {
		return 0, fmt.Errorf("缺少字段 %s", key)
	}
	v, err := strconv.ParseFloat(raw, 64)
	if err != nil {
		return 0, fmt.Errorf("字段 %s=%q 不是浮点: %w", key, raw, err)
	}
	return v, nil
}

func dynamicKVBool(m map[string]string, key string) (bool, error) {
	raw, ok := m[key]
	if !ok {
		return false, fmt.Errorf("缺少字段 %s", key)
	}
	switch raw {
	case "true":
		return true, nil
	case "false":
		return false, nil
	}
	return false, fmt.Errorf("字段 %s=%q 不是布尔", key, raw)
}

// ParseDynamicLine 把一行 DYN-ROUTE 决策解析回原始输入、now 与记录分数。
func ParseDynamicLine(line string) (DynamicInput, int64, float64, error) {
	if !strings.HasPrefix(strings.TrimSpace(line), "DYN-ROUTE ") {
		return DynamicInput{}, 0, 0, fmt.Errorf("不是 DYN-ROUTE 决策行: %q", line)
	}
	m := parseDynamicKV(line)
	var in DynamicInput
	var err error
	if in.Name = m["candidate"]; in.Name == "" {
		return in, 0, 0, fmt.Errorf("缺少 candidate: %q", line)
	}
	in.Source = m["source"]
	if in.Local, err = dynamicKVBool(m, "local"); err != nil {
		return in, 0, 0, err
	}
	if in.Priority, err = dynamicKVInt(m, "priority_raw"); err != nil {
		return in, 0, 0, err
	}
	if in.OrderIndex, err = dynamicKVInt(m, "order_index"); err != nil {
		return in, 0, 0, err
	}
	if in.Wanted, err = dynamicKVBool(m, "wanted"); err != nil {
		return in, 0, 0, err
	}
	if in.CPUCores, err = dynamicKVInt(m, "cpu"); err != nil {
		return in, 0, 0, err
	}
	in.MemTotalMB, err = strconv.ParseInt(strings.TrimSuffix(m["mem_total"], "MB"), 10, 64)
	if err != nil {
		return in, 0, 0, fmt.Errorf("mem_total=%q: %w", m["mem_total"], err)
	}
	for key, dst := range map[string]*int64{"mem_avail": &in.MemAvailMB, "mem_budget": &in.MemBudgetMB, "est_mb": &in.EstMB} {
		raw := strings.TrimSuffix(m[key], "MB")
		v, perr := strconv.ParseInt(raw, 10, 64)
		if perr != nil {
			return in, 0, 0, fmt.Errorf("%s=%q: %w", key, m[key], perr)
		}
		*dst = v
	}
	if in.Load1, err = dynamicKVFloat(m, "load1"); err != nil {
		return in, 0, 0, err
	}
	slots := m["sessions"]
	left, right, ok := strings.Cut(slots, "/")
	if !ok {
		return in, 0, 0, fmt.Errorf("sessions=%q 不是 used/max", slots)
	}
	if in.Sessions, err = strconv.ParseInt(left, 10, 64); err != nil {
		return in, 0, 0, fmt.Errorf("sessions used=%q: %w", left, err)
	}
	if right != "∞" {
		if in.MaxSessions, err = strconv.Atoi(right); err != nil {
			return in, 0, 0, fmt.Errorf("sessions max=%q: %w", right, err)
		}
	}
	if in.FreeSessions, err = dynamicKVInt(m, "free_sessions"); err != nil {
		return in, 0, 0, err
	}
	in.UptimeS, err = strconv.Atoi(strings.TrimSuffix(m["uptime"], "s"))
	if err != nil {
		return in, 0, 0, fmt.Errorf("uptime=%q: %w", m["uptime"], err)
	}
	in.LeaseRemainingS = -1
	if lr := m["lease_remaining"]; lr != DynamicUnknownValueS {
		in.LeaseRemainingS, err = strconv.ParseInt(strings.TrimSuffix(lr, "s"), 10, 64)
		if err != nil {
			return in, 0, 0, fmt.Errorf("lease_remaining=%q: %w", lr, err)
		}
	}
	if in.Failures, err = dynamicKVInt(m, "failures"); err != nil {
		return in, 0, 0, err
	}
	if in.CooldownUntil, err = dynamicKVInt64(m, "cooldown_until"); err != nil {
		return in, 0, 0, err
	}
	in.SpawnSuccess = -1
	if sp := m["spawn_success"]; sp != DynamicUnknownValueS {
		in.SpawnSuccess, err = strconv.ParseFloat(sp, 64)
		if err != nil {
			return in, 0, 0, fmt.Errorf("spawn_success=%q: %w", sp, err)
		}
	}
	if in.OS, err = strconv.Unquote(m["os"]); err != nil {
		in.OS = strings.Trim(m["os"], "\"")
	}
	if in.Draining, err = dynamicKVBool(m, "draining"); err != nil {
		return in, 0, 0, err
	}
	if in.AdapterFits, err = dynamicKVBool(m, "adapter_fits"); err != nil {
		return in, 0, 0, err
	}
	now, err := dynamicKVInt64(m, "now")
	if err != nil {
		return in, 0, 0, err
	}
	score, err := dynamicKVFloat(m, "score")
	if err != nil {
		return in, 0, 0, err
	}
	return in, now, score, nil
}

// ReplayDynamicLines 逐行回放 DYN-ROUTE 决策：解析记录的原始输入与 now，
// 重新打分并与记录分数对账（日志 3 位小数，容差 5e-4）。非 DYN-ROUTE 行
// （如 DYN-SHADOW）跳过。任一台对不上即返回错误，不静默吞掉。
func ReplayDynamicLines(lines []string) ([]DynamicDecision, error) {
	out := make([]DynamicDecision, 0, len(lines))
	for i, line := range lines {
		if !strings.HasPrefix(strings.TrimSpace(line), "DYN-ROUTE ") {
			continue
		}
		in, now, recorded, err := ParseDynamicLine(line)
		if err != nil {
			return out, fmt.Errorf("第 %d 行: %w", i+1, err)
		}
		got := scoreDynamic(in, now)
		if diff := got.Score - recorded; diff > 0.0005 || diff < -0.0005 {
			return out, fmt.Errorf("第 %d 行 %s 分数不可回放：记录 %.6f 重算 %.6f", i+1, in.Name, recorded, got.Score)
		}
		out = append(out, got)
	}
	if len(out) == 0 {
		return nil, fmt.Errorf("没有可回放的 DYN-ROUTE 行")
	}
	return out, nil
}
