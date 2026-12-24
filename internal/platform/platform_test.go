package platform

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

// 契约测试：无 build tag，三平台都必须通过。只断言 README 承诺的语义，
// 不断言实现细节（如 shell 的确切路径）。

func TestContractInfoMatchesRuntime(t *testing.T) {
	info := Current().Info()
	if info.OS != NormalizeOS(runtime.GOOS) || info.OS == OSUnknown {
		t.Errorf("OS = %q, want normalized %q", info.OS, runtime.GOOS)
	}
	if info.Arch != NormalizeArch(runtime.GOARCH) {
		t.Errorf("Arch = %q, want normalized %q", info.Arch, runtime.GOARCH)
	}
	switch info.Env {
	case EnvNative, EnvContainer, EnvWSL:
	default:
		t.Errorf("Env = %q, want native/container/wsl on a supported OS", info.Env)
	}
	if runtime.GOOS != "linux" && info.Env == EnvWSL {
		t.Errorf("Env = wsl on %s; WSL is a Linux-side kind only", runtime.GOOS)
	}
}

func TestContractNormalize(t *testing.T) {
	osCases := map[string]OS{
		"linux": OSLinux, "Darwin": OSDarwin, "macos": OSDarwin,
		"win32": OSWindows, "Windows": OSWindows, "freebsd": OSUnknown, "": OSUnknown,
	}
	for in, want := range osCases {
		if got := NormalizeOS(in); got != want {
			t.Errorf("NormalizeOS(%q) = %q, want %q", in, got, want)
		}
	}
	archCases := map[string]Arch{
		"amd64": ArchAMD64, "x86_64": ArchAMD64, "aarch64": ArchARM64,
		"arm64": ArchARM64, "riscv64": ArchUnknown,
	}
	for in, want := range archCases {
		if got := NormalizeArch(in); got != want {
			t.Errorf("NormalizeArch(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestContractClassifyLinuxEnv(t *testing.T) {
	cases := []struct {
		release   string
		container bool
		want      EnvKind
	}{
		{"5.15.0-microsoft-standard-WSL2", false, EnvWSL},
		{"5.15.0-microsoft-standard-WSL2", true, EnvWSL}, // WSL 优先
		{"6.8.0-generic", true, EnvContainer},
		{"6.8.0-generic", false, EnvNative},
		{"", false, EnvNative},
	}
	for _, c := range cases {
		if got := classifyLinuxEnv(c.release, c.container); got != c.want {
			t.Errorf("classifyLinuxEnv(%q,%v) = %q, want %q", c.release, c.container, got, c.want)
		}
	}
}

func TestContractShell(t *testing.T) {
	p := Current()
	sh := p.Shell()
	if sh.Name == "" || sh.Path == "" {
		t.Fatalf("Shell = %+v, want non-empty Name/Path", sh)
	}
	script := "echo hi"
	argv := sh.Args(script)
	if argv[0] != sh.Path || argv[len(argv)-1] != script {
		t.Errorf("Args(%q) = %v, want [Path ... script] with script intact", script, argv)
	}
	switch runtime.GOOS {
	case "windows":
		if sh.Name != "cmd.exe" {
			t.Errorf("windows default shell = %q, want cmd.exe", sh.Name)
		}
	default:
		if sh.Name != "sh" {
			t.Errorf("%s default shell = %q, want sh", runtime.GOOS, sh.Name)
		}
		// 真跑一次：script 语义必须成立。
		out, err := sh.Command("printf platform-ok").Output()
		if err != nil || string(out) != "platform-ok" {
			t.Errorf("shell command out=%q err=%v, want platform-ok", out, err)
		}
	}
	if runtime.GOOS != "windows" {
		if _, err := p.PowerShell(); !errors.Is(err, ErrUnsupported) {
			t.Errorf("PowerShell() err = %v, want ErrUnsupported off Windows", err)
		}
	}
}

func TestContractPaths(t *testing.T) {
	paths := Current().Paths()
	if paths.Home == "" || !filepath.IsAbs(paths.Home) {
		t.Errorf("Home = %q, want non-empty absolute", paths.Home)
	}
	if paths.Temp == "" || !filepath.IsAbs(paths.Temp) {
		t.Errorf("Temp = %q, want non-empty absolute", paths.Temp)
	}
	for name, dir := range map[string]string{"Config": paths.Config, "Cache": paths.Cache, "Data": paths.Data} {
		if dir != "" && !filepath.IsAbs(dir) {
			t.Errorf("%s = %q, want absolute or empty (never relative)", name, dir)
		}
	}
	if runtime.GOOS == "windows" {
		if paths.ExecutableSuffix != ".exe" || paths.PathListSeparator != ';' {
			t.Errorf("windows suffix/sep = %q/%q, want .exe/;", paths.ExecutableSuffix, paths.PathListSeparator)
		}
		if got := paths.ExecutableName("bridge"); got != "bridge.exe" {
			t.Errorf("ExecutableName(bridge) = %q, want bridge.exe", got)
		}
		if got := paths.ExecutableName("bridge.exe"); got != "bridge.exe" {
			t.Errorf("ExecutableName(bridge.exe) = %q, want unchanged", got)
		}
	} else {
		if paths.ExecutableSuffix != "" || paths.PathListSeparator != ':' {
			t.Errorf("unix suffix/sep = %q/%q, want \"\"/:", paths.ExecutableSuffix, paths.PathListSeparator)
		}
		if got := paths.ExecutableName("bridge"); got != "bridge" {
			t.Errorf("ExecutableName(bridge) = %q, want bridge", got)
		}
	}
}

func TestContractSignals(t *testing.T) {
	for _, sig := range []Signal{SignalTerm, SignalInt, SignalKill} {
		if _, err := sig.OS(); err != nil {
			t.Errorf("%s.OS() err = %v, want supported on all platforms", sig, err)
		}
	}
	for _, sig := range []Signal{SignalHup, SignalQuit, SignalUsr1, SignalUsr2} {
		_, err := sig.OS()
		if runtime.GOOS == "windows" {
			if !errors.Is(err, ErrUnsupportedSignal) {
				t.Errorf("%s.OS() err = %v, want ErrUnsupportedSignal on windows", sig, err)
			}
		} else if err != nil {
			t.Errorf("%s.OS() err = %v, want supported on unix", sig, err)
		}
	}
	if got := SignalTerm.String(); got != "TERM" {
		t.Errorf("SignalTerm.String() = %q, want TERM", got)
	}
}

func TestContractProcess(t *testing.T) {
	proc := Current().Process()
	if !proc.Alive(os.Getpid()) {
		t.Error("Alive(self) = false, want true")
	}
	// pid<=1 必须拒绝（防误杀），且不真正发信号。
	for _, pid := range []int{0, 1, -1} {
		if err := proc.Signal(pid, SignalTerm, false); err == nil {
			t.Errorf("Signal(%d, TERM, false) = nil, want error", pid)
		}
		if err := proc.Signal(pid, SignalTerm, true); err == nil {
			t.Errorf("Signal(%d, TERM, true) = nil, want error", pid)
		}
	}
	if proc.IsTerminal(nil) {
		t.Error("IsTerminal(nil) = true, want false")
	}
}

func TestContractService(t *testing.T) {
	svc := Current().Service()
	wantKind := map[string]string{
		"linux": "systemd", "darwin": "launchd", "windows": "windows-service",
	}[runtime.GOOS]
	if svc.Kind() != wantKind {
		t.Errorf("Service.Kind() = %q, want %q", svc.Kind(), wantKind)
	}
	if !svc.Available() {
		// 不可用时所有操作必须以 ErrUnsupported 降级，不得 panic/挂死。
		ctx := context.Background()
		if _, err := svc.Status(ctx, "bridge-nonexistent"); !errors.Is(err, ErrUnsupported) {
			t.Errorf("Status err = %v, want ErrUnsupported when unavailable", err)
		}
		if err := svc.Start(ctx, "bridge-nonexistent"); !errors.Is(err, ErrUnsupported) {
			t.Errorf("Start err = %v, want ErrUnsupported when unavailable", err)
		}
	}
}

func TestContractNotifyStop(t *testing.T) {
	ch := make(chan os.Signal, 1)
	stop := Notify(ch)
	stop() // 必须可安全调用
}
