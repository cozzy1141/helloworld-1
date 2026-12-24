package main

// KAGGLE-ALIAS-503 B 路：relay 503 空载快速失败换候选 + 半开恢复。
//
// 旧形态：空载端点（19021-19023 条目无执行端注册）与真失败共用
// failure cooldown 语义进连接期排队，短 cooldown 滚动续期，整段烧完
// 10m 排队预算才 queue_exhausted（累计 63 次）。
//
// 新形态（入队前判定，不占排队预算）：
//   - 空载段逐条跳过并记机器行（endpoint/failure_class=empty_backend/
//     error_code/waited_ms=0），立即换下一候选；
//   - 全候选空载（确定不可用）立即 supply_exhausted 显形（<30s，实际
//     毫秒级），不进 FIFO 队列；
//   - 真失败（backend_busy/mcp_tunnel/cooldown）保留 cooldown，只等
//     到期一次、上限 30s，禁止滚动续等；
//   - 排队期间空载端点新注册（fresh 心跳探活通过）自动回池，但先
//     1 路 canary：本进程只放行该端点一条目标，其余 ready 目标本轮
//     不并行压上；canary 真失败走既有 NoteFailure cooldown，空载
//     复发不计数（sched.IsEmptyBackendReason 单点分类）。
//
// 逃生：BRIDGE_DISPATCH_FASTFAIL=0/off 时整体关闭（回旧排队语义）。

import (
	"fmt"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/stickland1101/bridge/internal/preflight"
	"github.com/stickland1101/bridge/internal/sched"
)

// cooldownWaitCap 是真失败 cooldown 单次等待上限：只等到期一次。
const cooldownWaitCap = 30 * time.Second

// candidateWaitPlan 是入队前对拒绝段的分类结论。
type candidateWaitPlan struct {
	// SkipRows 是空载跳过机器行（每空载端点一行）。
	SkipRows []string
	// EmptyNames 是本轮判为空载的端点名（半开恢复跟踪用）。
	EmptyNames map[string]bool
	// SupplyExhausted 表示无 ready 且全部拒绝段为空载：立即终局。
	SupplyExhausted bool
	// Wait/WaitKnown：非空载拒绝段的单次等待上限。WaitKnown=false
	// 表示含未知类拒绝，调用方保留既有排队预算语义。
	Wait      time.Duration
	WaitKnown bool
}

var cooldownLeftRe = regexp.MustCompile(`cooldown:\s*([0-9]+h[0-9]+m|[0-9]+(?:\.[0-9]+)?(?:ms|s|m|h)(?:[0-9]+(?:\.[0-9]+)?s)?)\s+left`)

// parseCooldownLeft 解析「cooldown: 8s left / 5m0s left / 2h05m left」。
func parseCooldownLeft(reason string) (time.Duration, bool) {
	m := cooldownLeftRe.FindStringSubmatch(strings.ToLower(reason))
	if m == nil {
		return 0, false
	}
	s := m[1]
	if i := strings.Index(s, "h"); i > 0 && strings.HasSuffix(s, "m") && !strings.Contains(s, "ms") {
		h, err1 := strconv.Atoi(s[:i])
		min, err2 := strconv.Atoi(strings.TrimSuffix(s[i+1:], "m"))
		if err1 == nil && err2 == nil {
			return time.Duration(h)*time.Hour + time.Duration(min)*time.Minute, true
		}
		return 0, false
	}
	d, err := time.ParseDuration(s)
	return d, err == nil
}

// planCandidateWait 分类 rejected 文本（「name: reason; name: reason」）。
// hasReady 表示已有可用目标：空载只跳过记行，绝不 supply_exhausted。
func planCandidateWait(rejected string, hasReady bool) candidateWaitPlan {
	plan := candidateWaitPlan{EmptyNames: map[string]bool{}}
	if v := strings.TrimSpace(os.Getenv("BRIDGE_DISPATCH_FASTFAIL")); v == "0" || strings.EqualFold(v, "off") {
		return plan
	}
	rejected = strings.TrimSpace(rejected)
	if rejected == "" {
		return plan
	}
	segments := 0
	nonEmpty := 0
	unknown := false
	saturated := false
	var cooldownWait time.Duration
	cooldownSeen := false
	for _, seg := range strings.Split(rejected, "; ") {
		seg = strings.TrimSpace(seg)
		if seg == "" {
			continue
		}
		name, reason := seg, seg
		if i := strings.Index(seg, ": "); i > 0 {
			name, reason = strings.TrimSpace(seg[:i]), strings.TrimSpace(seg[i+2:])
		}
		segments++
		lower := strings.ToLower(reason)
		switch {
		case sched.IsEmptyBackendReason(reason):
			plan.EmptyNames[name] = true
			plan.SkipRows = append(plan.SkipRows, fmt.Sprintf(
				"empty_backend_skip endpoint=%s failure_class=%s error_code=%s waited_ms=0",
				name, sched.FailureClassEmptyBackend, sched.FailureClassEmptyBackend))
		case strings.Contains(lower, "backend_busy") || strings.Contains(lower, "mcp_tunnel"):
			nonEmpty++
			// 真失败保留 cooldown：无结构化到期时按上限等一次。
			if !cooldownSeen || cooldownWaitCap < cooldownWait {
				cooldownWait = cooldownWaitCap
			}
			cooldownSeen = true
		case strings.Contains(lower, "cooldown"):
			nonEmpty++
			wait := cooldownWaitCap
			if d, ok := parseCooldownLeft(reason); ok && d > 0 {
				wait = d
			}
			if wait > cooldownWaitCap {
				wait = cooldownWaitCap
			}
			// 多候选冷却取最早到期者：等一次到它解冻即可换候选。
			if !cooldownSeen || wait < cooldownWait {
				cooldownWait = wait
			}
			cooldownSeen = true
		case strings.Contains(lower, "saturated"):
			nonEmpty++
			saturated = true
		default:
			nonEmpty++
			unknown = true
		}
	}
	if segments == 0 {
		return plan
	}
	if !hasReady && nonEmpty == 0 {
		plan.SupplyExhausted = true
		plan.Wait, plan.WaitKnown = 0, true
		return plan
	}
	switch {
	case unknown:
		// 含未知类：不收紧既有预算（PASS_TO_PASS），空载行照记。
	case saturated:
		// 饱和保留既有 fastfail 60s 语义（caps-zero 已落地口径）。
		plan.Wait, plan.WaitKnown = 60*time.Second, true
	case cooldownSeen:
		plan.Wait, plan.WaitKnown = cooldownWait, true
	}
	return plan
}

// filterHalfOpenCanary 半开恢复：曾判空载的端点重新出现在 ready 目标
// 里时，本轮只放行它一条（canary），其余目标不并行压上。无空载历史
// 或恢复端点不在目标里时原样返回。
func filterHalfOpenCanary(emptyNames map[string]bool, targets []preflight.Target) ([]preflight.Target, bool) {
	if len(emptyNames) == 0 || len(targets) == 0 {
		return targets, false
	}
	for _, t := range targets {
		if emptyNames[t.Backend.Name] {
			return []preflight.Target{t}, true
		}
	}
	return targets, false
}

// supplyExhaustedRejected 给终局拒绝文本追加机器可读终局标记。
func supplyExhaustedRejected(rejected string) string {
	mark := "supply_exhausted failure_class=" + sched.FailureClassEmptyBackend +
		" error_code=supply_exhausted"
	if strings.Contains(rejected, "supply_exhausted") {
		return rejected
	}
	if strings.TrimSpace(rejected) == "" {
		return mark
	}
	return rejected + "; " + mark
}
