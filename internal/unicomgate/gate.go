// Package unicomgate judges whether the unicom-win resident may be enabled.
// Enable requires native Windows (no WSL2), known arch, platform capability
// probes, whitelist + canary, and an owned unexpired handle. Missing != ok.
package unicomgate

import "strings"

type Probe struct {
	OS, Arch, Env string
	ShellOK, PathsOK, ProcessOK, ServiceOK, WhitelistOK, CanaryOK bool
	Owner, Handle string
	DeadlineUnix, NowUnix int64
}

type Verdict struct {
	OK bool
	Blockers []string
}

func JudgeUnicomEnable(p Probe) Verdict {
	var b []string
	switch strings.TrimSpace(p.OS) {
	case "windows":
	case "":
		b = append(b, "os_unknown")
	default:
		b = append(b, "os_not_windows")
	}
	if p.Arch != "amd64" && p.Arch != "arm64" { b = append(b, "arch_unknown") }
	switch strings.TrimSpace(p.Env) {
	case "native":
	case "":
		b = append(b, "env_unknown")
	default:
		b = append(b, "env_not_native")
	}
	if !p.ShellOK { b = append(b, "shell_not_ok") }
	if !p.PathsOK { b = append(b, "paths_not_ok") }
	if !p.ProcessOK { b = append(b, "process_not_ok") }
	if !p.ServiceOK { b = append(b, "service_not_ok") }
	if !p.WhitelistOK { b = append(b, "whitelist_not_ok") }
	if !p.CanaryOK { b = append(b, "canary_not_ok") }
	if strings.TrimSpace(p.Owner) == "" { b = append(b, "owner_missing") }
	if strings.TrimSpace(p.Handle) == "" { b = append(b, "handle_missing") }
	if p.NowUnix == 0 { b = append(b, "now_missing") }
	if p.DeadlineUnix == 0 {
		b = append(b, "deadline_missing")
	} else if p.NowUnix != 0 && p.DeadlineUnix <= p.NowUnix {
		b = append(b, "deadline_expired")
	}
	return Verdict{OK: len(b) == 0, Blockers: b}
}

func AuditLine(v Verdict) string {
	if v.OK { return "unicom_enable_ok=true" }
	return "unicom_enable_ok=false blockers=" + strings.Join(v.Blockers, ",")
}
