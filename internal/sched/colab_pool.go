// P0-3 多租约准入 + 在途预留（2026-11-29）。
//
// 背景：准入只评估 proxy 探活采样到的一个租约（colabAdmission 只算传入的
// Candidate），池里其它租约（尤其是 role=active 的 colab-d）根本不在候选集
// 里；30 秒健康缓存 + 无在途预留导致 burst 全挤同一台（P0-2：6 路探针全落
// colab-b，colab-d 0 路，尽管 d 更健康、剩余时间更长）。
//
// 本文件实现 K8s filter→score→bind + Envoy P2C 防聚集 + Netflix 在途预留的
// 最小版（只取模式与算法，不装本体）：
//   - ColabAdmissionForPool：对全部候选租约各算一份准入（复用 colabAdmission
//     的全部门限），按 free_sessions/(1+load_per_cpu) 打分取最优；全部不
//     合格才拒绝。
//   - 在途预留：选中租约后记一笔 +1（60 秒 TTL，文件持久化，见下）；打分与
//     槽位门限都扣掉在途数，burst 不再全挤同一台。
//
// ROOTFIX-L3FIX2（2026-12-02）：预留是「一次派发一笔」而不是「一个后端行
// 一笔」——一次 Choose 内池准入只评估/预留一次（见 preflight 的池决策缓存），
// 且 acp-remote 在绑定成功/失败/换端/迁移后都显式交还（见
// ColabAdmissionForPoolReserved 的注释）。之前一次派发可以在 7 行 colab 上
// 各记一笔、且从不释放，只靠 TTL 兜底，重试速率一高就把槽位门限饱和。
//
// 为什么预留要落文件而不是放内存：调用方（acp-remote / bridge exec）都是一
// 次性进程，每次派发都是新进程；内存计数器跨进程看不见，防不了 herd。
// 文件用 updateJSON 的 flock + 原子重命名，多个一次性进程并发写是安全的；
// TTL 到期自动失效，进程崩溃也不泄漏（最多 60 秒的保守低估）。
package sched

import (
	"fmt"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

// InflightTTL 是在途预留的有效期：覆盖一次 Initialize（最长 60 秒超时），
// 到期自动失效；绑定成功后调用方也可显式释放（ReleaseColabInflight）。
const InflightTTL = 60 * time.Second

// —— 在途预留（文件持久化，colab-inflight.json，与 colab-lease.json 同目录）——

// inflightEntry 是一台租约的在途预留：每条预留各有自己的到期时间（一次派发
// 一条）。计数 = 未过期的条数。旧格式（count + expires_at）读进来时
// Expires 为空，按 0 条处理（安全方向：旧预留直接失效，不阻塞准入）。
type inflightEntry struct {
	Expires []int64 `json:"expires"`
}

type inflightFile struct {
	Version      int                      `json:"version"`
	Reservations map[string]inflightEntry `json:"reservations"`
}

// inflightPath 由租约文件位置推导；租约状态未启用时返回 ""（预留关闭）。
func (s *ColabRuntimeState) inflightPath() string {
	if s == nil || s.LeasePath == "" {
		return ""
	}
	return filepath.Join(filepath.Dir(s.LeasePath), "colab-inflight.json")
}

// InflightCounts 返回各后端未过期的在途预留数。文件缺失/损坏按空处理。
func (s *ColabRuntimeState) InflightCounts(now time.Time) map[string]int {
	out := map[string]int{}
	p := s.inflightPath()
	if p == "" {
		return out
	}
	var f inflightFile
	if readJSON(p, &f) != nil {
		return out
	}
	for name, e := range f.Reservations {
		if n := countUnexpired(e.Expires, now.Unix()); n > 0 {
			out[name] = n
		}
	}
	return out
}

// countUnexpired 数出未过期的条数（每条预留独立到期，不过期的不算）。
func countUnexpired(expires []int64, nowUnix int64) int {
	n := 0
	for _, e := range expires {
		if e > nowUnix {
			n++
		}
	}
	return n
}

// pruneExpired 去掉已过期的条目，返回剩余条数。
func pruneExpired(expires []int64, nowUnix int64) []int64 {
	out := expires[:0]
	for _, e := range expires {
		if e > nowUnix {
			out = append(out, e)
		}
	}
	return out
}

// ReserveInflight 给某后端记一笔在途 +1，TTL 内有效。写失败时返回错误，
// 调用方应忽略（预留是尽力而为的防聚集提示，不应阻塞准入）。
func (s *ColabRuntimeState) ReserveInflight(backend string, ttl time.Duration, now time.Time) error {
	p := s.inflightPath()
	if p == "" || backend == "" {
		return nil
	}
	if ttl <= 0 {
		ttl = InflightTTL
	}
	return updateJSON(p, &inflightFile{Version: 1, Reservations: map[string]inflightEntry{}},
		func(v any) error {
			f := v.(*inflightFile)
			if f.Reservations == nil {
				f.Reservations = map[string]inflightEntry{}
			}
			// 顺手清掉过期条目，避免文件无限增长。
			for name, e := range f.Reservations {
				e.Expires = pruneExpired(e.Expires, now.Unix())
				if len(e.Expires) == 0 {
					delete(f.Reservations, name)
				} else {
					f.Reservations[name] = e
				}
			}
			// 每条预留独立到期：新派发只追加一条，不刷新已有条目的 TTL，
			// 计数 = 过去 60 秒内的派发数，不会越积越多。
			e := f.Reservations[backend]
			e.Expires = append(e.Expires, now.Add(ttl).Unix())
			f.Reservations[backend] = e
			return nil
		})
}

// ReleaseInflight 给某后端减一笔在途（绑定成功/失败后调用；TTL 会兜底）。
func (s *ColabRuntimeState) ReleaseInflight(backend string) error {
	p := s.inflightPath()
	if p == "" || backend == "" {
		return nil
	}
	return updateJSON(p, &inflightFile{Version: 1, Reservations: map[string]inflightEntry{}},
		func(v any) error {
			f := v.(*inflightFile)
			e, ok := f.Reservations[backend]
			if !ok {
				return errNoWrite
			}
			// 去掉一条（最早到期的那条，即最先记下的那笔预留）。
			e.Expires = pruneExpired(e.Expires, time.Now().Unix())
			if len(e.Expires) == 0 {
				return errNoWrite
			}
			e.Expires = e.Expires[1:]
			if len(e.Expires) == 0 {
				delete(f.Reservations, backend)
			} else {
				f.Reservations[backend] = e
			}
			return nil
		})
}

// RenewInflight 续期某后端的一笔在途预留：条数不变，只把到期时间往后推。
//
// 为什么需要（ROOTFIX-L3FIX5）：预留的 TTL（60s）是按「一次 Initialize」
// 估的，但一次派发在绑定前还要下工件、推工作区、传 env 文件，实测可以远超
// 60s。TTL 一过，别的派发就看不到这笔在途数——burst 又全挤回同一台（L5R3
// 的 5 个探针全落 colab-e 就是这么来的）。
//
// 实现上不引入预留 ID：同租约的多笔预留互相等价，续期 = 追加一条
// now+ttl、丢掉最早到期的那条，净条数不变（不会越续越多），也不会把别人
// 的预留提前作废。
//
// 返回 false 表示该租约上已经没有这笔预留（过期被清理/已被交还），调用方
// 应重新记账（ReserveInflight）而不是凭空续期。
func (s *ColabRuntimeState) RenewInflight(backend string, ttl time.Duration, now time.Time) (bool, error) {
	p := s.inflightPath()
	if p == "" || backend == "" {
		return false, nil
	}
	if ttl <= 0 {
		ttl = InflightTTL
	}
	renewed := false
	err := updateJSON(p, &inflightFile{Version: 1, Reservations: map[string]inflightEntry{}},
		func(v any) error {
			f := v.(*inflightFile)
			if f.Reservations == nil {
				f.Reservations = map[string]inflightEntry{}
			}
			for name, e := range f.Reservations {
				e.Expires = pruneExpired(e.Expires, now.Unix())
				if len(e.Expires) == 0 {
					delete(f.Reservations, name)
				} else {
					f.Reservations[name] = e
				}
			}
			e, ok := f.Reservations[backend]
			if !ok || len(e.Expires) == 0 {
				return errNoWrite
			}
			// 条数不变：丢最早到期的一条，追加本次续期的那条。
			e.Expires = append(e.Expires[1:], now.Add(ttl).Unix())
			f.Reservations[backend] = e
			renewed = true
			return nil
		})
	return renewed, err
}

// ReleaseColabInflight 是 Manager 上的便捷方法（供调用方在绑定结束后清预留）。
func (m *Manager) ReleaseColabInflight(backend string) {
	if m == nil || m.Colab == nil || backend == "" {
		return
	}
	_ = m.Colab.ReleaseInflight(backend)
}

// RenewColabInflight 是 Manager 上的续期便捷方法（见 RenewInflight）。
func (m *Manager) RenewColabInflight(backend string, now time.Time) bool {
	if m == nil || m.Colab == nil || backend == "" {
		return false
	}
	ok, err := m.Colab.RenewInflight(backend, InflightTTL, now)
	return err == nil && ok
}

// —— 多租约准入 ——

// LiveLeasesForPool 返回 colab 租约文件里能接新会话的租约（旧入口）。
func (s *ColabRuntimeState) LiveLeasesForPool(now time.Time) []ColabLease {
	return s.LiveLeasesForPoolKind(LeaseKindColab, now)
}

// LiveLeasesForPoolKind 返回某类别租约文件里能接新会话的租约：状态
// active/starting、未过期、未 degraded、未 draining。角色不限（active / warm /
// pool 都是服务新会话的角色；role 为空的旧记录也算）。按后端名排序，决策
// 可复现。注意：排空/冷却/槽位/内存/负载等细门限不在这里判，留给
// colabAdmission 按每台的实时健康逐台算。
func (s *ColabRuntimeState) LiveLeasesForPoolKind(kind string, now time.Time) []ColabLease {
	if s == nil {
		return nil
	}
	nowUnix := now.Unix()
	var out []ColabLease
	for _, l := range s.leasesOfKind(kind) {
		if !leaseLive(l, nowUnix) || l.Degraded || l.Draining {
			continue
		}
		out = append(out, l)
	}
	// 决策要可复现：同分租约按名字定序（调用方不再依赖 map 迭代顺序）。
	sort.Slice(out, func(i, j int) bool { return out[i].Backend < out[j].Backend })
	return out
}

// ColabAdmissionForPool 对全部候选租约逐台准入并取最优（P0-3）。
//
// 每台都用 colabAdmission 的全部既有门限（租约/排空/冷却/槽位/内存/负载，
// 阈值不变）；在途预留数从 free 里扣掉；打分按 free_sessions/(1+load_per_cpu)
// （K8s LeastAllocated 的等价物：倾向空闲节点、分散负载）；只有全部不合
// 格才拒绝。选中后记一笔在途预留（60 秒 TTL）。
//
// 调用方（preflight）负责把每台的实时健康探好、装进 Candidate；这里只做
// 决策，不发网络请求。
//
// 返回值不带预留句柄：需要显式释放的调用方（acp-remote 的派发热路径）用
// ColabAdmissionForPoolReserved，否则预留只能靠 60 秒 TTL 过期。
func (m *Manager) ColabAdmissionForPool(cands []Candidate, now time.Time, sessionSlots bool) ColabAdmission {
	adm, _ := m.ColabAdmissionForPoolReserved(cands, now, sessionSlots)
	return adm
}

// ColabAdmissionForPoolReserved 与 ColabAdmissionForPool 相同，但额外返回
// 本决策占用的那笔在途预留对应的后端名（ROOTFIX-L3FIX2）。
//
// 预留的生命周期必须与「一次派发」对齐：调用方拿到 inflight 后，无论绑定
// 成功、失败、取消还是改选别的租约，都要调用 ReleaseColabInflight(inflight)
// 交还这笔预留——绑定成功后会话由执行端健康里的 sessions 计数，预留的使命
// 已经结束；绑定失败则本来就该归还。改动前没有任何调用方释放，失败的
// 重试尝试在同一个 60 秒窗口里不断记账，把 sessions+inflight 抬过
// max_sessions，池准入整池被拒（2026-12-02 事故）。
//
// inflight 为空表示本次决策没有记账（拒绝、预留关闭或写失败）：预留是
// 尽力而为的防聚集提示，写失败不阻塞准入。
func (m *Manager) ColabAdmissionForPoolReserved(cands []Candidate, now time.Time, sessionSlots bool) (ColabAdmission, string) {
	label := poolLabel(cands)
	if m == nil {
		return ColabAdmission{Admitted: false, Reason: label + " pool: scheduler not initialized", Code: WaitReasonLeaseUnknown}, ""
	}
	if len(cands) == 0 {
		return ColabAdmission{Admitted: false, Reason: label + " pool: no lease candidates", Code: WaitReasonLeaseUnknown}, ""
	}
	var inflight map[string]int
	if m.Colab != nil {
		inflight = m.Colab.InflightCounts(now)
	}
	res := m.poolDecide(cands, inflight, now, sessionSlots)
	if len(res.admitted) == 0 {
		return res.rejection(len(cands)), ""
	}
	best := res.admitted[0]
	reserved := ""
	if m.Colab != nil {
		// 尽力而为：写失败也不阻塞准入（防聚集降级为无预留）。只有真写进去
		// 的那一笔才算“持有”，交还时不会误扣别人的预留。
		if err := m.Colab.ReserveInflight(best.cand.Name, InflightTTL, now); err == nil {
			reserved = best.cand.Name
		}
	}
	adm := best.adm
	adm.Reason = poolBestReason(adm.Reason, len(res.admitted), best.score)
	return adm, reserved
}

// ColabAdmissionForPoolClaim 是对并发 burst 真正安全的准入：读在途、打分、
// 记预留三步在同一把文件锁里完成（ROOTFIX-L3FIX5）。
//
// 为什么必须原子：ColabAdmissionForPoolReserved 是「先读 InflightCounts、
// 再决策、最后写 ReserveInflight」三步。N 个一次性进程（codeg 一次批量派
// N 条会话就是 N 个 acp-remote）同时进来时，每个都读到 0 在途，于是每个
// 都算出同一台最优——预留只对“串行”派发生效。L5R3 的 5 个探针全落 colab-e
// （DIST {"colab-e":5}）就是这种 herd：所有进程都在同一瞬间看见空闲池。
//
// 这里把决策放进 updateJSON 的临界区（flock + 原子重命名）：并发派发被
// 文件锁串行化，后到的一定能看到前面刚记下的在途数，打分因此递减，N 条
// 会话自然摊到多台租约上。
//
// 与 ColabAdmissionForPoolReserved 的契约一致：返回的 inflight 句柄必须由
// 调用方在绑定结束时交还（ReleaseColabInflight），写失败时句柄为空。
func (m *Manager) ColabAdmissionForPoolClaim(cands []Candidate, now time.Time, sessionSlots bool) (ColabAdmission, string) {
	if m == nil || m.Colab == nil {
		return m.ColabAdmissionForPoolReserved(cands, now, sessionSlots)
	}
	p := m.Colab.inflightPath()
	if p == "" {
		// 租约状态未启用（无租约文件）：预留本来就关闭了，退回非原子路径。
		return m.ColabAdmissionForPoolReserved(cands, now, sessionSlots)
	}
	if len(cands) == 0 {
		return ColabAdmission{Admitted: false, Reason: poolLabel(cands) + " pool: no lease candidates", Code: WaitReasonLeaseUnknown}, ""
	}
	var adm ColabAdmission
	reserved := ""
	err := updateJSON(p, &inflightFile{Version: 1, Reservations: map[string]inflightEntry{}},
		func(v any) error {
			f := v.(*inflightFile)
			if f.Reservations == nil {
				f.Reservations = map[string]inflightEntry{}
			}
			// 顺手清过期条目，让「看见的在途」与真实持有对齐。
			for name, e := range f.Reservations {
				e.Expires = pruneExpired(e.Expires, now.Unix())
				if len(e.Expires) == 0 {
					delete(f.Reservations, name)
				} else {
					f.Reservations[name] = e
				}
			}
			counts := make(map[string]int, len(f.Reservations))
			for name, e := range f.Reservations {
				counts[name] = len(e.Expires)
			}
			res := m.poolDecide(cands, counts, now, sessionSlots)
			if len(res.admitted) == 0 {
				adm = res.rejection(len(cands))
				// 拒绝不记账（没有中标租约，也就没有要交还的东西）。
				return errNoWrite
			}
			best := res.admitted[0]
			e := f.Reservations[best.cand.Name]
			e.Expires = append(e.Expires, now.Add(InflightTTL).Unix())
			f.Reservations[best.cand.Name] = e
			adm = best.adm
			adm.Reason = poolBestReason(adm.Reason, len(res.admitted), best.score)
			reserved = best.cand.Name
			return nil
		})
	if err != nil {
		// 文件锁/IO 失败：退回非原子决策（防聚集降级），不阻塞派发。
		return m.ColabAdmissionForPoolReserved(cands, now, sessionSlots)
	}
	return adm, reserved
}

// poolScored 是一台通过准入的候选租约及其得分。
type poolScored struct {
	adm   ColabAdmission
	cand  Candidate
	score float64
}

// poolOutcome 是一次池决策的结果（通过者已排序，或全部被拒的明细）。
type poolOutcome struct {
	label      string
	admitted   []poolScored
	rejects    []string
	rejectCode string
}

// poolLabel 返回这组池候选的类别名（colab/kaggle/modelscope），用于拒绝文案。
// 空候选集默认 colab（保持旧文案）。
func poolLabel(cands []Candidate) string {
	for _, c := range cands {
		if k := c.LeaseKind(); k != "" {
			return k
		}
	}
	return LeaseKindColab
}

// rejection 把全部被拒的明细拼成一条准入结论。
func (o poolOutcome) rejection(n int) ColabAdmission {
	code := o.rejectCode
	if code == "" {
		code = WaitReasonLeaseUnknown
	}
	label := o.label
	if label == "" {
		label = LeaseKindColab
	}
	return ColabAdmission{
		Admitted: false,
		Reason:   fmt.Sprintf("%s pool: all %d leases rejected: %s", label, n, strings.Join(o.rejects, "; ")),
		Code:     code,
	}
}

// poolDecide 对候选逐台准入并按分数降序排序。纯函数：不发网络请求、不写文件，
// 在途数由调用方传入（非原子路径与原子 claim 共用同一份打分逻辑）。
func (m *Manager) poolDecide(cands []Candidate, inflight map[string]int, now time.Time, sessionSlots bool) poolOutcome {
	out := poolOutcome{label: poolLabel(cands)}
	for _, c := range cands {
		n := 0
		if inflight != nil {
			n = inflight[c.Name]
		}
		// 在途数折进 Sessions：槽位门限（colabAdmission 内）与打分都按
		// “已用 + 在途”算，burst 里后到的派发自动避开刚被占的租约。
		adj := c
		adj.Sessions = c.Sessions + int64(n)
		adm := m.colabAdmission(adj, now, sessionSlots)
		if !adm.Admitted {
			out.rejects = append(out.rejects, fmt.Sprintf("%s: %s", c.Name, adm.Reason))
			if out.rejectCode == "" && adm.Code != "" {
				out.rejectCode = adm.Code
			}
			continue
		}
		out.admitted = append(out.admitted, poolScored{adm: adm, cand: c, score: poolScore(c, n)})
	}
	sort.SliceStable(out.admitted, func(i, j int) bool {
		if out.admitted[i].score != out.admitted[j].score {
			return out.admitted[i].score > out.admitted[j].score
		}
		if out.admitted[i].adm.RemainingS != out.admitted[j].adm.RemainingS {
			return out.admitted[i].adm.RemainingS > out.admitted[j].adm.RemainingS
		}
		return out.admitted[i].cand.Name < out.admitted[j].cand.Name
	})
	return out
}

// poolBestReason 给中标结论补上池视图（台数、得分），便于日志排障。
func poolBestReason(reason string, n int, score float64) string {
	return fmt.Sprintf("%s（pool 最优：%d 台通过，score=%.2f）", reason, n, score)
}

// poolScore 按 free_sessions/(1+load_per_cpu) 打分：空闲越多、负载越低，
// 分越高。inflight 是该租约的在途预留数，从 free 里扣掉。
//
// 没有会话容量信号（MaxSessions/FreeSessions 均为 0）时不能直接按负载排：
// 那样在途预留就完全不参与决策，一批同时到达的派发会全落负载最低的那台
// （L5R3 的 DIST {"colab-e":5}）。这里把在途数乘进分母，保底让「刚被占的
// 租约」分数下降，burst 因此能摊开。
// leasePreferredAgeS：Colab 租约“已证明稳定”的年龄门槛（秒）。
// 与 colab-lab 侧 SHORT_LIVED_S / sync_min_age_s 同口径：Google 约 300s
// 回收空闲 runtime，<900s 的租约仍处在高回收风险窗口。
const leasePreferredAgeS = 900

// leasePreference 是 P0-5 的打分修正系数：把「已跑稳的租约」排在
// 「刚建好还没接过会话的租约」前面，避免调度器把新任务派给随时会被
// 回收的空闲新租约、触发又一轮 bootstrap/churn。
//
//   - 已有会话（Sessions>0）：×1.05 —— 在用的租约证明 serve 正常；
//   - 年龄 ≥900s：×1.15 —— 已度过 Google 的高回收风险窗口；
//   - 年龄 <900s 且没有会话：×0.8 —— 空闲新租约降权；
//   - 年龄未知（LeaseStarted=0，旧租约文件/健康自报）：不调整（×1.0），
//     不能让缺字段把老租约误判成“新租约”。
//
// 该系数只影响候选排序，准入阈值（colabPoolPolicy）完全不变。
func leasePreference(c Candidate, now int64) float64 {
	kind := c.Kind
	if kind == "" {
		kind = c.RuntimeKind
	}
	if kind != LeaseKindColab {
		return 1.0
	}
	w := 1.0
	if c.Sessions > 0 {
		w *= 1.05
	}
	if c.LeaseStarted > 0 && now > 0 {
		if now-c.LeaseStarted >= leasePreferredAgeS {
			w *= 1.15
		} else if c.Sessions == 0 {
			w *= 0.8
		}
	}
	return w
}

func poolScore(c Candidate, inflight int) float64 {
	return poolScoreAt(c, inflight, time.Now().Unix())
}

func poolScoreAt(c Candidate, inflight int, now int64) float64 {
	var free int64 = -1
	if c.MaxSessions > 0 {
		free = int64(c.MaxSessions) - c.Sessions - int64(inflight)
	} else if c.FreeSessions > 0 {
		free = int64(c.FreeSessions) - int64(inflight)
	}
	loadPerCPU := 0.0
	if c.CPU > 0 {
		loadPerCPU = c.Load1 / float64(c.CPU)
	}
	var score float64
	if free < 0 {
		// 无容量信号：仍把在途数乘进分母，让 burst 里后到的派发避开刚被
		// 占的租约（否则预留对打分完全不起作用）。
		score = 1.0 / ((1.0 + loadPerCPU) * (1.0 + float64(inflight)))
	} else {
		score = float64(free) / (1.0 + loadPerCPU)
	}
	return score * leasePreference(c, now)
}
