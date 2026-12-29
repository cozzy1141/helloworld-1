package platform

import "testing"

// 场景表冻结（relay-multi-3 §五 1/3/5/6）：逻辑路径渲染、停止三场景、
// capability 硬过滤、声明不扩权。then_hash 见 task-table 行。

func TestRenderLogicalPathThreeStyles(t *testing.T) {
	roots := map[string]string{"workspace": "/work", "tmp": "/tmp"}
	got, err := RenderLogical(PathStylePOSIX, roots, "workspace", "repo/a.go")
	if err != nil || got != "/work/repo/a.go" {
		t.Fatalf("posix render = %q, %v", got, err)
	}
	winRoots := map[string]string{"workspace": `C:\work`, "tmp": `C:\Temp`}
	got, err = RenderLogical(PathStyleWindows, winRoots, "workspace", "repo/a.go")
	if err != nil || got != `C:\work\repo\a.go` {
		t.Fatalf("windows render = %q, %v", got, err)
	}
	// 字面量物理路径进协议字段必须被拒（/tmp 毒循环根因）。
	for _, rel := range []string{"/tmp/x", `C:\work\x`, "../escape", "a/../../escape", ""} {
		if _, err := RenderLogical(PathStylePOSIX, roots, "workspace", rel); err == nil {
			t.Errorf("rel %q accepted, want reject", rel)
		}
	}
	// Windows 保留名拒绝；未知逻辑根拒绝（UNKNOWN 不猜）。
	if _, err := RenderLogical(PathStyleWindows, winRoots, "workspace", "CON"); err == nil {
		t.Error("reserved name CON accepted on windows")
	}
	if _, err := RenderLogical(PathStylePOSIX, roots, "nope", "a"); err == nil {
		t.Error("unknown logical root accepted")
	}
}

func TestStopStagesThreeScenarios(t *testing.T) {
	turn := StopStages(OSLinux, StopTurn)
	if len(turn) == 0 || turn[0].Signal != SignalInt || turn[0].Group {
		t.Fatalf("stop-turn must interrupt single process first: %+v", turn)
	}
	sess := StopStages(OSLinux, StopSession)
	if len(sess) < 2 || sess[0].Signal != SignalTerm || !sess[0].Group || sess[len(sess)-1].Signal != SignalKill {
		t.Fatalf("stop-session must TERM group then KILL: %+v", sess)
	}
	kill := StopStages(OSWindows, StopKill)
	if len(kill) != 1 || kill[0].Signal != SignalKill || !kill[0].Group || kill[0].Mechanism == "" {
		t.Fatalf("windows kill must be tree kill with mechanism: %+v", kill)
	}
	if got := StopStages(OSUnknown, StopKill); got != nil {
		t.Fatalf("unknown OS must not guess stop plan: %+v", got)
	}
}

func baseManifest() CapManifest {
	return CapManifest{
		OS: OSLinux, Arch: ArchAMD64, PathStyle: PathStylePOSIX, Shell: "sh",
		Toolchain:  map[string]string{"go": "1.27", "git": "2.43"},
		Workspaces: map[string]string{"bridge": "real"},
		CredRepos:  []string{"bridge"},
		Features:   []string{"steer", "drain"},
	}
}

func TestMatchHardFilterReasons(t *testing.T) {
	m := baseManifest()
	ok, reasons := Match(m, Requirement{OS: OSLinux, Tools: []string{"go"}, Workspace: "bridge", Feature: "steer"}, []string{"bridge"})
	if !ok || len(reasons) != 0 {
		t.Fatalf("matching manifest rejected: %v", reasons)
	}
	cases := []struct {
		req  Requirement
		want string
	}{
		{Requirement{OS: OSWindows}, "os_mismatch"},
		{Requirement{PathStyle: PathStyleWindows}, "path_style_mismatch"},
		{Requirement{Tools: []string{"node"}}, "toolchain_unknown:node"},
		{Requirement{Workspace: "colab-lab"}, "workspace_absent:colab-lab"},
		{Requirement{Feature: "gpu"}, "feature_absent:gpu"},
	}
	for _, c := range cases {
		ok, reasons := Match(m, c.req, nil)
		if ok || len(reasons) == 0 || reasons[0] != c.want {
			t.Errorf("req %+v => ok=%v reasons=%v, want %s", c.req, ok, reasons, c.want)
		}
	}
	seed := baseManifest()
	seed.Workspaces["bridge"] = "seed"
	if ok, reasons := Match(seed, Requirement{Workspace: "bridge"}, nil); ok || reasons[0] != "workspace_seed:bridge" {
		t.Errorf("seed workspace => %v %v", ok, reasons)
	}
}

func TestMatchDeclarationDoesNotGrantCred(t *testing.T) {
	m := baseManifest() // 自报 cred bridge
	ok, reasons := Match(m, Requirement{CredRepo: "bridge"}, nil) // broker 未登记
	if ok || len(reasons) == 0 || reasons[0] != "cred_not_granted:bridge" {
		t.Fatalf("self-declared cred granted access: ok=%v %v", ok, reasons)
	}
	if ok, _ := Match(m, Requirement{CredRepo: "bridge"}, []string{"bridge"}); !ok {
		t.Fatal("granted cred repo rejected")
	}
}

func TestMatchLeaseWindow(t *testing.T) {
	m := baseManifest()
	exp := int64(1_000_000)
	m.LeaseExpiresAtMS = &exp
	if ok, reasons := Match(m, Requirement{NowMS: exp + 1}, nil); ok || reasons[0] != "lease_expired" {
		t.Fatalf("expired lease matched: %v %v", ok, reasons)
	}
	if ok, reasons := Match(m, Requirement{NowMS: exp - 1000, MaxDurationMS: 2000}, nil); ok || reasons[0] != "lease_too_short" {
		t.Fatalf("overlong task matched short lease: %v %v", ok, reasons)
	}
	// 常驻 lease nil 禁填假到期：不因时长被过滤。
	if ok, _ := Match(baseManifest(), Requirement{NowMS: exp, MaxDurationMS: 1 << 40}, nil); !ok {
		t.Fatal("resident (nil lease) filtered by duration")
	}
}

func TestCurrentManifestCoherent(t *testing.T) {
	m := CurrentManifest()
	info := Current().Info()
	if m.OS != info.OS || m.Arch != info.Arch || m.Shell == "" {
		t.Fatalf("manifest incoherent with Info: %+v vs %+v", m, info)
	}
	want := PathStylePOSIX
	if info.OS == OSWindows {
		want = PathStyleWindows
	}
	if m.PathStyle != want {
		t.Fatalf("path_style = %q, want %q", m.PathStyle, want)
	}
	if m.LeaseExpiresAtMS != nil {
		t.Fatal("current manifest must not invent lease expiry")
	}
}
