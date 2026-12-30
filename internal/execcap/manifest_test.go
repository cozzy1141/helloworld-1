package execcap

import (
	"reflect"
	"testing"
)

// 场景表（冻结）：capability manifest 硬过滤
// Given manifest 声明 os/toolchain/workspace/cred/时长上限
// When 任务需求逐项不符、或关键字段 UNKNOWN
// Then 硬过滤出局且带理由码（UNKNOWN 不填 0、不派平台专属任务）
// 声明不扩权：manifest 自报 cred 全仓，未登记授权仍拒绝
// generation fencing：旧代关闭不删新代注册；决策可回放（每候选一条 Decision）

func testManifest() Manifest {
	return Manifest{
		NodeID: "win-1", Kind: "executor", Generation: 3,
		Capability: Capability{OS: "windows", Arch: "amd64", Shell: "powershell",
			PathStyle: "windows", ProcessModel: "job-object", Signals: []string{"ctrl-c", "ctrl-break"}},
		Toolchain:    map[string]string{"go": "1.27", "node": ""},
		Workspaces:   map[string]string{"bridge": "real", "colab-lab": "seed"},
		CredRepos:    []string{"bridge"},
		MaxJobMinute: 0,
	}
}

func TestMatchManifestAccept(t *testing.T) {
	req := ManifestRequirement{
		Kind: "executor", Repo: "bridge", CredRepo: "bridge", JobMinutes: 30,
		Capability: Capability{OS: "windows", PathStyle: "windows", Signals: []string{"ctrl-break"}},
		Toolchain:  []string{"go"},
	}
	d := MatchManifest(testManifest(), req)
	if !d.Accepted || len(d.Reasons) != 0 || d.NodeID != "win-1" {
		t.Errorf("decision=%+v", d)
	}
}

func TestMatchManifestHardFilterReasons(t *testing.T) {
	m := testManifest()
	cases := []struct {
		name string
		req  ManifestRequirement
		want string
	}{
		{"kind", ManifestRequirement{Kind: "build"}, "kind_mismatch"},
		{"os mismatch", ManifestRequirement{Capability: Capability{OS: "linux"}}, "os_mismatch"},
		{"shell mismatch", ManifestRequirement{Capability: Capability{Shell: "bash"}}, "shell_mismatch"},
		{"signal missing", ManifestRequirement{Capability: Capability{Signals: []string{"term"}}}, "signals_missing"},
		{"toolchain unknown ver", ManifestRequirement{Toolchain: []string{"node"}}, "toolchain_unknown:node"},
		{"toolchain absent", ManifestRequirement{Toolchain: []string{"python"}}, "toolchain_unknown:python"},
		{"workspace seed", ManifestRequirement{Repo: "colab-lab"}, "workspace_seed"},
		{"workspace absent", ManifestRequirement{Repo: "okx"}, "workspace_absent"},
		{"cred missing", ManifestRequirement{CredRepo: "okx"}, "cred_repo_missing"},
	}
	for _, c := range cases {
		d := MatchManifest(m, c.req)
		if d.Accepted || !reflect.DeepEqual(d.Reasons, []string{c.want}) {
			t.Errorf("%s: decision=%+v want [%s]", c.name, d, c.want)
		}
	}
	// UNKNOWN 关键字段：旧端只报 os，平台专属需求硬过滤（与 Match 的兼容放行不同）
	old := Manifest{NodeID: "old", Kind: "executor", Capability: Capability{OS: "linux"}}
	d := MatchManifest(old, ManifestRequirement{Capability: Capability{PathStyle: "posix"}})
	if d.Accepted || !reflect.DeepEqual(d.Reasons, []string{"path_style_unknown"}) {
		t.Errorf("unknown decision=%+v", d)
	}
	// build 节点时长：超 6h 硬顶出局；上限 UNKNOWN 不派带时长需求的 build 任务
	act := testManifest()
	act.Kind, act.MaxJobMinute = "build", 360
	if d = MatchManifest(act, ManifestRequirement{Kind: "build", JobMinutes: 361}); d.Accepted ||
		!reflect.DeepEqual(d.Reasons, []string{"job_too_long"}) {
		t.Errorf("job decision=%+v", d)
	}
	act.MaxJobMinute = 0
	if d = MatchManifest(act, ManifestRequirement{Kind: "build", JobMinutes: 60}); d.Accepted ||
		!reflect.DeepEqual(d.Reasons, []string{"job_limit_unknown"}) {
		t.Errorf("job unknown decision=%+v", d)
	}
}

func TestManifestDeclaredDoesNotGrant(t *testing.T) {
	m := testManifest()
	m.CredRepos = []string{"bridge", "okx", "newapi"}
	if AuthorizeRepo(m, nil, "okx") {
		t.Error("declared cred must not grant permission")
	}
	if !AuthorizeRepo(m, []string{"okx"}, "okx") {
		t.Error("granted repo should authorize")
	}
	if AuthorizeRepo(m, []string{"bridge"}, "okx") {
		t.Error("other granted repo must not authorize")
	}
}

func TestManifestGenerationFencingAndSelect(t *testing.T) {
	if ShouldDeleteOnClose(3, 2) {
		t.Error("old generation close must not delete newer registration")
	}
	if !ShouldDeleteOnClose(3, 3) {
		t.Error("same generation close deletes")
	}
	win, lin := testManifest(), testManifest()
	lin.NodeID, lin.Capability.OS, lin.Capability.PathStyle = "lin-1", "linux", "posix"
	accepted, decisions := SelectManifests([]Manifest{win, lin},
		ManifestRequirement{Capability: Capability{OS: "linux"}})
	if len(accepted) != 1 || accepted[0].NodeID != "lin-1" || len(decisions) != 2 {
		t.Errorf("accepted=%v decisions=%+v", accepted, decisions)
	}
	if err := testManifest().Validate(); err != nil {
		t.Errorf("validate: %v", err)
	}
	bad := testManifest()
	bad.Kind, bad.Workspaces = "spaceship", map[string]string{"bridge": "maybe"}
	if err := bad.Validate(); err == nil {
		t.Error("bad manifest want validate error")
	}
}
