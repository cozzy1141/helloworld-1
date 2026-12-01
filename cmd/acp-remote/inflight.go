// ROOTFIX-L3FIX2：池内在途预留的生命周期（acp-remote 侧接线）。
//
// 背景（2026-12-02 事故）：preflight 的池准入会给选中的租约记一笔在途预留
// （colab-inflight.json，60 秒 TTL），让 burst 里后到的派发避开刚被占的租约。
// 但 P0-3 落地时只有记账、没有任何调用方释放：绑定失败、重试换端、迁移改选
// 全都只靠 TTL 兜底。加上一次派发在 7 行 colab kind 上各记一笔（见
// preflight.poolCache）、重试速率远高于 1 笔/60 秒，预留数涨到 49–56 条，
// 槽位门限把预留折进 Sessions 后 adj.Sessions ≥ max_sessions，池准入整池
// 全拒（colab-f 真实 sessions=10、max=58），codeg 批量 cancelled。
//
// 这里的约定：
//   - 一次派发最多持有一笔预留（preflight 已保证一次 Choose 只记一笔）；
//   - 接手（hold）与交还（release）都幂等：重选循环不会重复记账，交还也不
//     会误扣别的派发的预留；
//   - 绑定成功（首个 Welcome）、绑定失败、换端、迁移改选、进程退出（defer）
//     都会交还——绑定成功后会话由执行端健康里的 sessions 计数，预留的使命
//     已经结束。
package main

import (
	"sort"
	"sync"

	"github.com/stickland1101/bridge/internal/preflight"
	"github.com/stickland1101/bridge/internal/sched"
)

// inflightHold 记录本次派发当前持有的在途预留（按租约名去重）。
//
// nil 安全：测试里直接构造 &acpRunner{} 也能调用。
type inflightHold struct {
	mgr  *sched.Manager
	mu   sync.Mutex
	held map[string]bool
}

func newInflightHold(mgr *sched.Manager) *inflightHold {
	return &inflightHold{mgr: mgr, held: map[string]bool{}}
}

// hold 接手一个落点的在途预留。name 为空（非池路径）或已经持有时为 no-op。
func (h *inflightHold) hold(name string) {
	if h == nil || name == "" {
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.held == nil {
		h.held = map[string]bool{}
	}
	h.held[name] = true
}

// release 交还一个落点的在途预留。没持有时为 no-op（幂等，不误扣）。
func (h *inflightHold) release(name string) {
	if h == nil || name == "" {
		return
	}
	h.mu.Lock()
	if !h.held[name] {
		h.mu.Unlock()
		return
	}
	delete(h.held, name)
	mgr := h.mgr
	h.mu.Unlock()
	if mgr != nil {
		mgr.ReleaseColabInflight(name)
	}
}

// releaseAll 交还当前持有的全部预留（换端、迁移、退出时的兜底）。
func (h *inflightHold) releaseAll() {
	if h == nil {
		return
	}
	h.mu.Lock()
	names := make([]string, 0, len(h.held))
	for n := range h.held {
		names = append(names, n)
	}
	h.held = map[string]bool{}
	mgr := h.mgr
	h.mu.Unlock()
	if mgr == nil {
		return
	}
	for _, n := range names {
		mgr.ReleaseColabInflight(n)
	}
}

// discardInflight 丢弃一个不承接的预留（持有中则交还，否则直接抹掉那一笔）。
// 用于「本次 Choose 记了账，但选中的落点不是它」的路径。
func (r *acpRunner) discardInflight(name string) {
	if r == nil || name == "" {
		return
	}
	r.inflight.hold(name)
	r.inflight.release(name)
}

// names 返回当前持有的预留（排序，便于日志与断言）。
func (h *inflightHold) names() []string {
	if h == nil {
		return nil
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	out := make([]string, 0, len(h.held))
	for n := range h.held {
		out = append(out, n)
	}
	sort.Strings(out)
	return out
}

// holdTarget 接手 preflight 目标自带的预留句柄（可能是空：非池路径）。
func (h *inflightHold) holdTarget(t preflight.Target) {
	if h == nil {
		return
	}
	h.hold(t.Inflight)
}
