package execcap

import "testing"

var (
	linuxCap = Capability{OS: "linux", Arch: "amd64", Shell: "bash", PathStyle: "posix",
		ProcessModel: "posix-process-group", Signals: []string{"term", "kill", "int", "usr1"},
		ServiceManager: "systemd", EnvType: "container"}
	winCap = Capability{OS: "windows", Arch: "amd64", Shell: "powershell", PathStyle: "windows",
		ProcessModel: "job-object", Signals: []string{"ctrl-c", "ctrl-break"},
		ServiceManager: "scm", EnvType: "resident"}
	macCap = Capability{OS: "darwin", Arch: "arm64", Shell: "zsh", PathStyle: "posix",
		ProcessModel: "posix-process-group", Signals: []string{"term", "kill", "int"},
		ServiceManager: "launchd", EnvType: "resident"}
)

func TestMatchMatrix(t *testing.T) {
	cases := []struct {
		name string
		cap  Capability
		req  Capability
		ok   bool
	}{
		{"no requirement", winCap, Capability{}, true},
		{"posix shell req rejects windows cap", winCap, Capability{Shell: "posix"}, false},
		{"posix path req rejects windows cap", winCap, Capability{PathStyle: "posix"}, false},
		{"powershell req rejects linux cap", linuxCap, Capability{Shell: "powershell"}, false},
		{"windows path req rejects mac cap", macCap, Capability{PathStyle: "windows"}, false},
		{"posix req accepts mac cap", macCap, Capability{Shell: "posix", PathStyle: "posix"}, true},
		{"launchd req only mac", linuxCap, Capability{ServiceManager: "launchd"}, false},
		{"launchd req accepts mac", macCap, Capability{ServiceManager: "launchd"}, true},
		{"systemd req rejects scm", winCap, Capability{ServiceManager: "systemd"}, false},
		{"process-group req rejects job-object", winCap, Capability{ProcessModel: "posix-process-group"}, false},
		{"job-object req rejects process-group", macCap, Capability{ProcessModel: "job-object"}, false},
		{"signal subset ok", linuxCap, Capability{Signals: []string{"SIGTERM", "usr1"}}, true},
		{"signal missing usr1 on mac", macCap, Capability{Signals: []string{"usr1"}}, false},
		{"posix signal req rejects windows cap", winCap, Capability{Signals: []string{"term"}}, false},
		{"container req rejects resident", winCap, Capability{EnvType: "container"}, false},
		{"leased req rejects container", linuxCap, Capability{EnvType: "leased"}, false},
		{"arch mismatch", macCap, Capability{Arch: "amd64"}, false},
		{"arch alias", linuxCap, Capability{Arch: "x86_64"}, true},
		{"bash req vs sh-only cap", Capability{Shell: "sh"}, Capability{Shell: "bash"}, false},
		// unknown 兼容 + 禁止默认：只报 os 不推导任何其它能力。
		{"old executor unknown compat", Capability{}, Capability{OS: "linux", Shell: "posix", Signals: []string{"term"}, EnvType: "leased"}, true},
		{"os-only windows: shell unknown, no posix/windows default", Capability{OS: "windows"}, Capability{Shell: "posix", PathStyle: "posix", ProcessModel: "posix-process-group"}, true},
		{"os-only linux: no posix default assumed against powershell req", Capability{OS: "linux"}, Capability{Shell: "powershell"}, true},
		{"os-only still matches os dimension", Capability{OS: "windows"}, Capability{OS: "linux"}, false},
		{"explicit shell on windows honoured", Capability{OS: "windows", Shell: "bash", PathStyle: "posix"}, Capability{Shell: "posix", PathStyle: "posix"}, true},
	}
	for _, tc := range cases {
		ok, reason := Match(tc.cap, tc.req)
		if ok != tc.ok {
			t.Errorf("%s: Match(%+v,%+v)=%v (%s), want %v", tc.name, tc.cap, tc.req, ok, reason, tc.ok)
		}
		if !ok && reason == "" {
			t.Errorf("%s: rejection without reason", tc.name)
		}
	}
}

func TestMergeAndValidate(t *testing.T) {
	got := Merge(
		Capability{OS: "windows", Arch: "amd64", Signals: []string{"ctrl-c"}, EnvType: "resident"},
		Capability{OS: "darwin"},
	)
	if got.OS != "darwin" || got.Arch != "amd64" || len(got.Signals) != 1 || got.EnvType != "resident" {
		t.Fatalf("Merge = %+v, reported must win per-field", got)
	}
	for _, bad := range []Capability{
		{Shell: "tcsh"}, {PathStyle: "plan9"}, {ProcessModel: "fork"},
		{ServiceManager: "init"}, {EnvType: "cloud"},
	} {
		if err := bad.Validate(); err == nil {
			t.Errorf("Validate(%+v) = nil, want error", bad)
		}
	}
	if err := (Capability{OS: "freebsd", Arch: "riscv64", Shell: "sh", PathStyle: "posix",
		ProcessModel: "posix-process-group", ServiceManager: "none", EnvType: "vm"}).Validate(); err != nil {
		t.Fatalf("forward-compat os/arch rejected: %v", err)
	}
}

func TestRequirementFromEnvAndLocal(t *testing.T) {
	env := map[string]string{EnvRequireOS: "Darwin", EnvRequireSignals: "term, SIGUSR1", EnvRequireEnvType: "leased"}
	req := RequirementFromEnv(func(k string) string { return env[k] })
	if req.OS != "darwin" || len(req.Signals) != 2 || req.EnvType != "leased" {
		t.Fatalf("RequirementFromEnv = %+v", req)
	}
	local := Local()
	if local.OS == "" || local.Arch == "" {
		t.Fatalf("Local() = %+v, os/arch must be declared", local)
	}
	if err := local.Validate(); err != nil {
		t.Fatalf("Local() invalid: %v (%+v)", err, local)
	}
}
