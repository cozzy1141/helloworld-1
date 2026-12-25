package main

import "strings"

// §1.1 会话迁移保留 /work 隔离区判定件：收获（harvestIsolation）+ 恢复
// （restoreIsolationWork）的结果此前只有 warnings/note 文本，没有机器可判
// 结论——cap 截断丢目录静默、dirty 目录既未恢复也未 patch 导出时与
// preserved 在日志上不可区分。本判定件给单一口径：
//
//	unknown   无收获记录（未跑收获），Known=false，计数 nil 不填 0
//	none      源可达且无候选隔离目录，零动作正确
//	preserved 候选目录全部整包恢复，无警告/降级/丢弃
//	degraded  工作可达但降级：patch 导出、警告、恢复指引、cap 丢弃、
//	          非仓库目录未收获（内容未知）
//	lost_risk dirty 目录既未恢复也未 patch 导出，或源不可达无法确认
//
// 判定只读，不改变收获/恢复行为；调用方把 verdict 写日志/事件供验收判读。
type workIsoVerdict struct {
	Verdict  string   `json:"verdict"`
	Known    bool     `json:"known"`
	Reasons  []string `json:"reasons,omitempty"`
	Dirs     *int     `json:"dirs,omitempty"`
	Restored *int     `json:"restored,omitempty"`
	Patched  *int     `json:"patched,omitempty"`
	Dropped  *int     `json:"dropped,omitempty"`
}

func intPtr(n int) *int { return &n }

func judgeWorkIsolation(h *isolationHarvest, res *isoRestoreResult) workIsoVerdict {
	if h == nil {
		return workIsoVerdict{Verdict: "unknown", Reasons: []string{"no_harvest_record"}}
	}
	if h.Unreachable {
		// 源不可达：隔离目录是否存在/内容全未知，计数不填 0 冒充无目录。
		return workIsoVerdict{Verdict: "lost_risk", Known: true,
			Reasons: []string{"source_unreachable"}}
	}
	v := workIsoVerdict{Known: true, Dirs: intPtr(len(h.Dirs)), Dropped: intPtr(len(h.Dropped))}
	restored := map[string]bool{}
	patched := map[string]bool{}
	if res != nil {
		v.Restored = intPtr(len(res.Restored))
		v.Patched = intPtr(len(res.Patched))
		for _, p := range res.Restored {
			restored[p] = true
		}
		for _, p := range res.Patched {
			patched[p] = true
		}
	}
	if len(h.Dirs) == 0 && len(h.Dropped) == 0 {
		v.Verdict = "none"
		return v
	}
	lost, degraded := false, false
	if len(h.Dropped) > 0 {
		degraded = true
		v.Reasons = append(v.Reasons, "cap_dropped:"+strings.Join(h.Dropped, ","))
	}
	for _, d := range h.Dirs {
		switch {
		case restored[d.Path]:
		case patched[d.Path]:
			degraded = true
			v.Reasons = append(v.Reasons, "patch_export:"+d.Path)
		case d.dirty():
			lost = true
			v.Reasons = append(v.Reasons, "dirty_unrestored:"+d.Path)
		case len(d.Repos) == 0 && d.Spool == "":
			// 非仓库目录未收获：内容未知（可能有纯文件工作），不判 preserved。
			if d.Size > 0 {
				degraded = true
				v.Reasons = append(v.Reasons, "nonrepo_unharvested:"+d.Path)
			}
		default:
			// 干净仓库未恢复：clone 可重建，但与 preserved 区分。
			degraded = true
			v.Reasons = append(v.Reasons, "clean_unrestored:"+d.Path)
		}
		if len(d.Warnings) > 0 {
			degraded = true
			v.Reasons = append(v.Reasons, "harvest_warnings:"+d.Path)
		}
	}
	if res != nil && (len(res.Warnings) > 0 || len(res.Recovery) > 0) {
		degraded = true
		v.Reasons = append(v.Reasons, "restore_warnings")
	}
	switch {
	case lost:
		v.Verdict = "lost_risk"
	case degraded:
		v.Verdict = "degraded"
	default:
		v.Verdict = "preserved"
	}
	return v
}
