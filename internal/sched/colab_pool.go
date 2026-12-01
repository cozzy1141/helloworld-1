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

// ReleaseColabInflight 是 Manager 上的便捷方法（供调用方在绑定结束后清预留）。
func (m *Manager) ReleaseColabInflight(backend string) {
	if m == nil || m.Colab == nil || backend == "" {
		return
	}
	_ = m.Colab.ReleaseInflight(backend)
}

// —— 多租约准入 ——

// LiveLeasesForPool 返回租约文件里能接新会话的租约：状态 active/starting、
// 未过期、未 degraded、未 draining。角色不限（active / warm / pool 都是
// 服务新会话的角色；role 为空的旧记录也算）。按后端名排序，决策可复现。
// 注意：排空/冷却/槽位/内存/负载等细门限不在这里判，留给 colabAdmission
// 按每台的实时健康逐台算。
func (s *ColabRuntimeState) LiveLeasesForPool(now time.Time) []ColabLease {
	if s == nil {
		return nil
	}
	nowUnix := now.Unix()
	var out []ColabLease
	for _, l := range s.ColabLeases() {
		if !leaseLive(l, nowUnix) || l.Degraded || l.Draining {
			continue
		}
		out = append(out, l)
	}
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
	if m == nil {
		return ColabAdmission{Admitted: false, Reason: "colab pool: scheduler not initialized", Code: WaitReasonLeaseUnknown}, ""
	}
	if len(cands) == 0 {
		return ColabAdmission{Admitted: false, Reason: "colab pool: no lease candidates", Code: WaitReasonLeaseUnknown}, ""
	}
	var inflight map[string]int
	if m.Colab != nil {
		inflight = m.Colab.InflightCounts(now)
	}
	type scored struct {
		adm   ColabAdmission
		cand  Candidate
		score float64
	}
	var admitted []scored
	var rejects []string
	rejectCode := ""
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
			rejects = append(rejects, fmt.Sprintf("%s: %s", c.Name, adm.Reason))
			if rejectCode == "" && adm.Code != "" {
				rejectCode = adm.Code
			}
			continue
		}
		admitted = append(admitted, scored{adm: adm, cand: c, score: poolScore(c, n)})
	}
	if len(admitted) == 0 {
		code := rejectCode
		if code == "" {
			code = WaitReasonLeaseUnknown
		}
		// 拒绝路径不记预留：没有中标租约，也就没有要交还的东西。
		return ColabAdmission{
			Admitted: false,
			Reason:   fmt.Sprintf("colab pool: all %d leases rejected: %s", len(cands), strings.Join(rejects, "; ")),
			Code:     code,
		}, ""
	}
	sort.SliceStable(admitted, func(i, j int) bool {
		if admitted[i].score != admitted[j].score {
			return admitted[i].score > admitted[j].score
		}
		if admitted[i].adm.RemainingS != admitted[j].adm.RemainingS {
			return admitted[i].adm.RemainingS > admitted[j].adm.RemainingS
		}
		return admitted[i].cand.Name < admitted[j].cand.Name
	})
	best := admitted[0]
	reserved := ""
	if m.Colab != nil {
		// 尽力而为：写失败也不阻塞准入（防聚集降级为无预留）。只有真写进去
		// 的那一笔才算“持有”，交还时不会误扣别人的预留。
		if err := m.Colab.ReserveInflight(best.cand.Name, InflightTTL, now); err == nil {
			reserved = best.cand.Name
		}
	}
	best.adm.Reason = fmt.Sprintf("%s（pool 最优：%d 台通过，score=%.2f）",
		best.adm.Reason, len(admitted), best.score)
	return best.adm, reserved
}

// poolScore 按 free_sessions/(1+load_per_cpu) 打分：空闲越多、负载越低，
// 分越高。没有会话容量信号（MaxSessions/FreeSessions 均为 0）时退回只按
// 负载排（1/(1+load_per_cpu)）。inflight 是该租约的在途预留数，从 free
// 里扣掉。
func poolScore(c Candidate, inflight int) float64 {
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
	if free < 0 {
		return 1.0 / (1.0 + loadPerCPU)
	}
	return float64(free) / (1.0 + loadPerCPU)
}
