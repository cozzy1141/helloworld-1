package sched

import "testing"

func TestJudgeSupersededZombie6245Shape(t *testing.T) {
	// 6245 形态：已结算、分支被 successor 同支合入 beta、转录不增长、无活连接。
	v := JudgeSupersededZombie(Zombie6245Facts{
		Status: "in_progress", SettledTail: true, TranscriptGrowing: false,
		LiveConnection: false, BranchHeadKnown: true, HeadInBeta: true,
		SuccessorMerged: true, SuccessorKnown: true,
	})
	if v.Verdict != "superseded_close" || v.SuccessorNeeded || v.NextStep != "close_via_official_api" {
		t.Fatalf("6245 shape: %+v", v)
	}
	// 活 session 否决：字节增长永不收口。
	v = JudgeSupersededZombie(Zombie6245Facts{Status: "in_progress", SettledTail: true, TranscriptGrowing: true, BranchHeadKnown: true, HeadInBeta: true, SuccessorMerged: true, SuccessorKnown: true})
	if v.Verdict != "live" {
		t.Fatalf("growing must be live: %+v", v)
	}
	// 证据缺失 UNKNOWN 不填 0、不收口。
	v = JudgeSupersededZombie(Zombie6245Facts{Status: "in_progress", SettledTail: true})
	if v.Verdict != "unknown" || v.NextStep != "collect_evidence" {
		t.Fatalf("missing evidence unknown: %+v", v)
	}
	// 未被取代的僵尸：收口且须 successor。
	v = JudgeSupersededZombie(Zombie6245Facts{Status: "in_progress", SettledTail: false, BranchHeadKnown: true, HeadInBeta: false, SuccessorKnown: true, SuccessorMerged: false, Stalled: true})
	if v.Verdict != "zombie_close_successor" || !v.SuccessorNeeded {
		t.Fatalf("plain zombie: %+v", v)
	}
	// 未停长不收口。
	v = JudgeSupersededZombie(Zombie6245Facts{Status: "in_progress", BranchHeadKnown: true, SuccessorKnown: true})
	if v.Verdict != "unknown" {
		t.Fatalf("not stalled unknown: %+v", v)
	}
}
