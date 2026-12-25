package main

import (
	"context"
	"fmt"
	"strings"
	"testing"
	"time"
)

// §1.1 会话迁移保留 /work 隔离区判定件：收获+恢复结果必须有机器可判结论，
// cap 截断丢目录、dirty 目录未恢复、源不可达都不得静默判 preserved。

func TestJudgeWorkIsolationVerdicts(t *testing.T) {
	dirty := &isoDirHarvest{Path: "/work/bridge-x-uniq", Size: 4096,
		Repos: []*isoRepo{{Path: "/work/bridge-x-uniq", StatusLines: 2}}}
	clean := &isoDirHarvest{Path: "/work/bridge-y-uniq", Size: 4096,
		Repos: []*isoRepo{{Path: "/work/bridge-y-uniq"}}}

	cases := []struct {
		name string
		h    *isolationHarvest
		res  *isoRestoreResult
		want string
	}{
		{"nil harvest unknown", nil, nil, "unknown"},
		{"reachable empty none", &isolationHarvest{}, &isoRestoreResult{}, "none"},
		{"dirty restored preserved", &isolationHarvest{Dirs: []*isoDirHarvest{dirty}},
			&isoRestoreResult{Restored: []string{dirty.Path}}, "preserved"},
		{"clean restored preserved", &isolationHarvest{Dirs: []*isoDirHarvest{clean}},
			&isoRestoreResult{Restored: []string{clean.Path}}, "preserved"},
		{"dirty patched degraded", &isolationHarvest{Dirs: []*isoDirHarvest{dirty}},
			&isoRestoreResult{Patched: []string{dirty.Path}}, "degraded"},
		{"dirty neither lost_risk", &isolationHarvest{Dirs: []*isoDirHarvest{dirty}},
			&isoRestoreResult{}, "lost_risk"},
		{"unreachable lost_risk", &isolationHarvest{Unreachable: true},
			&isoRestoreResult{Note: "x"}, "lost_risk"},
		{"cap dropped degraded", &isolationHarvest{Dirs: []*isoDirHarvest{clean},
			Dropped: []string{"/work/bridge-z-uniq"}},
			&isoRestoreResult{Restored: []string{clean.Path}}, "degraded"},
		{"nonrepo unharvested degraded", &isolationHarvest{Dirs: []*isoDirHarvest{
			{Path: "/work/scratch-1", Size: 8192}}},
			&isoRestoreResult{}, "degraded"},
		{"warnings degraded", &isolationHarvest{Dirs: []*isoDirHarvest{dirty}},
			&isoRestoreResult{Restored: []string{dirty.Path}, Warnings: []string{"w"}}, "degraded"},
	}
	for _, tc := range cases {
		v := judgeWorkIsolation(tc.h, tc.res)
		if v.Verdict != tc.want {
			t.Fatalf("%s: verdict=%s reasons=%v want %s", tc.name, v.Verdict, v.Reasons, tc.want)
		}
		if tc.want == "unknown" && v.Known {
			t.Fatalf("%s: unknown must Known=false", tc.name)
		}
		if tc.want != "unknown" && !v.Known {
			t.Fatalf("%s: known verdict must Known=true", tc.name)
		}
	}
	// unreachable: counts unknown, not zero-filled as evidence of no dirs.
	v := judgeWorkIsolation(&isolationHarvest{Unreachable: true}, nil)
	if v.Dirs != nil || !strings.Contains(strings.Join(v.Reasons, ","), "source_unreachable") {
		t.Fatalf("unreachable verdict=%+v", v)
	}
}

// cap 截断的候选目录必须记录进 harvest.Dropped，不得静默丢。
func TestHarvestCapDroppedRecorded(t *testing.T) {
	now := time.Now().Unix()
	var sb strings.Builder
	for i := 0; i < maxIsolationDirs+2; i++ {
		fmt.Fprintf(&sb, "DIR\t/work/bridge-cap%d-uniq\t%d\t4096\n", i, now+int64(i))
	}
	src := isoTestSource(4096, "")
	src.discovery = sb.String()
	src.repos = ""
	h := harvestIsolation(context.Background(), src, "cap", nil, time.Now())
	defer h.cleanup()
	if len(h.Dirs) != maxIsolationDirs {
		t.Fatalf("dirs=%d want cap %d", len(h.Dirs), maxIsolationDirs)
	}
	if len(h.Dropped) != 2 {
		t.Fatalf("dropped=%v want 2 recorded", h.Dropped)
	}
	v := judgeWorkIsolation(h, &isoRestoreResult{})
	if v.Verdict == "preserved" || v.Verdict == "none" {
		t.Fatalf("cap-dropped must not judge %s: %+v", v.Verdict, v)
	}
}
