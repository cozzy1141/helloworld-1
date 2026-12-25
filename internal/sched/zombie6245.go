package sched

// 6245 形态通用化：session 已结算、分支被 successor 同支合入 beta，
// 旧闩锁冻结在 in_progress。判定件只给 verdict，收口走官方 API，禁硬改 DB。
type Zombie6245Facts struct {
	Status            string
	SettledTail       bool // 转录尾 turn_end 已结算
	TranscriptGrowing bool // 双快照字节增长
	LiveConnection    bool
	Stalled           bool // 停长超阈值
	BranchHeadKnown   bool
	HeadInBeta        bool // 分支头已是 beta 祖先
	SuccessorKnown    bool // successor 是否已合入可判
	SuccessorMerged   bool
}

type Zombie6245Verdict struct {
	Verdict         string `json:"verdict"` // live|superseded_close|zombie_close_successor|unknown
	SuccessorNeeded bool   `json:"successor_needed"`
	NextStep        string `json:"next_step"`
	Reason          string `json:"reason"`
}

func JudgeSupersededZombie(f Zombie6245Facts) Zombie6245Verdict {
	if f.TranscriptGrowing || f.LiveConnection {
		return Zombie6245Verdict{Verdict: "live", NextStep: "keep", Reason: "growing or live connection veto"}
	}
	if f.Status != "in_progress" {
		return Zombie6245Verdict{Verdict: "unknown", NextStep: "collect_evidence", Reason: "not in_progress latch"}
	}
	if !f.BranchHeadKnown || !f.SuccessorKnown {
		return Zombie6245Verdict{Verdict: "unknown", NextStep: "collect_evidence", Reason: "ancestry or successor evidence missing"}
	}
	if f.SettledTail && f.HeadInBeta && f.SuccessorMerged {
		return Zombie6245Verdict{Verdict: "superseded_close", SuccessorNeeded: false, NextStep: "close_via_official_api", Reason: "settled and superseded by merged successor"}
	}
	if f.Stalled && !f.SuccessorMerged {
		return Zombie6245Verdict{Verdict: "zombie_close_successor", SuccessorNeeded: true, NextStep: "close_via_official_api_then_successor", Reason: "stalled zombie not superseded"}
	}
	return Zombie6245Verdict{Verdict: "unknown", NextStep: "collect_evidence", Reason: "insufficient stall or settlement evidence"}
}
