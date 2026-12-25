// Package envassert is the pre-dispatch environment assertion gate:
// five machine-judged checks, any FAIL (or UNKNOWN) blocks dispatch.
package envassert

import (
	"encoding/json"
	"fmt"
	"os"
	"path"
	"strings"

	"github.com/stickland1101/bridge/internal/laneqsink"
)

type Verdict string

const (
	Pass    Verdict = "PASS"
	Fail    Verdict = "FAIL"
	Unknown Verdict = "UNKNOWN"
)

type Input struct {
	ExpectedProvider string
	ExpectedModel    string
	// SettingsPaths are the two settings.json locations read back.
	SettingsPaths           []string
	GitConfigPath           string
	ExpectedInsteadOfPrefix string // e.g. https://github.com/
	EnvPassthrough          []string
	RequiredEnvFlags        []string
	Workdir                 string
	FolderID                int
	Repo                    string // owner/name
}

type CheckResult struct {
	Name    string  `json:"name"`
	Verdict Verdict `json:"verdict"`
	Reason  string  `json:"reason,omitempty"`
}

type Report struct {
	Checks      []CheckResult `json:"checks"`
	CanDispatch bool          `json:"can_dispatch"`
}

type settings struct {
	DefaultProvider string `json:"defaultProvider"`
	DefaultModel    string `json:"defaultModel"`
}

func readSettings(p string) (settings, error) {
	b, err := os.ReadFile(p)
	if err != nil {
		return settings{}, err
	}
	var s settings
	if err := json.Unmarshal(b, &s); err != nil {
		return settings{}, err
	}
	return s, nil
}

func Check(in Input) Report {
	var checks []CheckResult
	add := func(name string, v Verdict, reason string) {
		checks = append(checks, CheckResult{name, v, reason})
	}

	// Read both settings once; missing/unparseable = UNKNOWN evidence.
	var ss []settings
	settingsErr := ""
	if len(in.SettingsPaths) != 2 {
		settingsErr = fmt.Sprintf("need exactly 2 settings paths, got %d", len(in.SettingsPaths))
	} else {
		for _, p := range in.SettingsPaths {
			s, err := readSettings(p)
			if err != nil {
				settingsErr = err.Error()
				break
			}
			ss = append(ss, s)
		}
	}

	// 1. provider+model dual readback against expectation.
	switch {
	case settingsErr != "":
		add("provider_model", Unknown, settingsErr)
	case in.ExpectedProvider == "" || in.ExpectedModel == "":
		add("provider_model", Unknown, "expected provider/model unset")
	default:
		v, reason := Pass, ""
		for i, s := range ss {
			if s.DefaultProvider != in.ExpectedProvider || s.DefaultModel != in.ExpectedModel {
				v, reason = Fail, fmt.Sprintf("settings[%d]=%s/%s want %s/%s", i, s.DefaultProvider, s.DefaultModel, in.ExpectedProvider, in.ExpectedModel)
			}
		}
		add("provider_model", v, reason)
	}

	// 2. insteadOf actually present in gitconfig (read, not assumed).
	if b, err := os.ReadFile(in.GitConfigPath); err != nil {
		add("insteadof", Unknown, err.Error())
	} else if in.ExpectedInsteadOfPrefix == "" {
		add("insteadof", Unknown, "expected insteadOf prefix unset")
	} else {
		found := false
		for _, line := range strings.Split(string(b), "\n") {
			l := strings.TrimSpace(line)
			if strings.HasPrefix(l, "insteadOf") {
				if _, val, ok := strings.Cut(l, "="); ok && strings.TrimSpace(val) == in.ExpectedInsteadOfPrefix {
					found = true
				}
			}
		}
		if found {
			add("insteadof", Pass, "")
		} else {
			add("insteadof", Fail, "no insteadOf = "+in.ExpectedInsteadOfPrefix)
		}
	}

	// 3. env-passthrough whitelist contains every required flag.
	{
		have := map[string]bool{}
		for _, e := range in.EnvPassthrough {
			have[strings.TrimSpace(e)] = true
		}
		var missing []string
		for _, f := range in.RequiredEnvFlags {
			if !have[f] {
				missing = append(missing, f)
			}
		}
		if len(in.RequiredEnvFlags) == 0 {
			add("env_passthrough", Unknown, "no required env flags declared")
		} else if len(missing) > 0 {
			add("env_passthrough", Fail, "missing "+strings.Join(missing, ","))
		} else {
			add("env_passthrough", Pass, "")
		}
	}

	// 4. folder = workdir bound to repo project (single truth MapWorkdir).
	if project, folderID, err := laneqsink.MapWorkdir(in.Workdir); err != nil {
		add("folder_workdir", Fail, err.Error())
	} else if folderID != in.FolderID {
		add("folder_workdir", Fail, fmt.Sprintf("workdir %s folder=%d want %d", in.Workdir, folderID, in.FolderID))
	} else if in.Repo != "" && path.Base(in.Repo) != project {
		add("folder_workdir", Fail, fmt.Sprintf("repo %s project=%s", in.Repo, project))
	} else {
		add("folder_workdir", Pass, "")
	}

	// 5. the two settings locations agree with each other.
	switch {
	case settingsErr != "":
		add("settings_consistent", Unknown, settingsErr)
	case ss[0] != ss[1]:
		add("settings_consistent", Fail, fmt.Sprintf("%s/%s != %s/%s", ss[0].DefaultProvider, ss[0].DefaultModel, ss[1].DefaultProvider, ss[1].DefaultModel))
	default:
		add("settings_consistent", Pass, "")
	}

	r := Report{Checks: checks, CanDispatch: true}
	for _, c := range checks {
		if c.Verdict != Pass {
			r.CanDispatch = false
		}
	}
	return r
}
