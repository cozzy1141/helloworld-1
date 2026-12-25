package envassert

import (
	"os"
	"path/filepath"
	"strings"

	"github.com/stickland1101/bridge/internal/laneqsink"
)

// Gate adapts Check to laneqsink.Config.EnvGate. base supplies the static
// evidence locations (gitconfig, insteadOf prefix, env passthrough); the
// per-dispatch coordinates come from the request. CanDispatch=false blocks.
func Gate(base Input) func(laneqsink.EnvGateRequest) (bool, string) {
	return func(req laneqsink.EnvGateRequest) (bool, string) {
		in := base
		in.ExpectedProvider = req.Provider
		in.ExpectedModel = req.Model
		if len(req.SettingsPaths) > 0 {
			in.SettingsPaths = req.SettingsPaths
		}
		in.Workdir = req.Workdir
		in.FolderID = req.FolderID
		rep := Check(in)
		if rep.CanDispatch {
			return true, ""
		}
		var bad []string
		for _, c := range rep.Checks {
			if c.Verdict != Pass {
				bad = append(bad, c.Name+"="+string(c.Verdict)+" "+c.Reason)
			}
		}
		return false, strings.Join(bad, "; ")
	}
}

// GateFromEnv builds the gate from BRIDGE_ENVASSERT_* env, or nil when
// BRIDGE_ENVASSERT is not 1/true/on (opt-in, default off).
func GateFromEnv() func(laneqsink.EnvGateRequest) (bool, string) {
	switch strings.ToLower(strings.TrimSpace(os.Getenv("BRIDGE_ENVASSERT"))) {
	case "1", "true", "on":
	default:
		return nil
	}
	home, _ := os.UserHomeDir()
	gitconfig := os.Getenv("BRIDGE_ENVASSERT_GITCONFIG")
	if gitconfig == "" {
		gitconfig = filepath.Join(home, ".gitconfig")
	}
	split := func(v string) []string {
		var out []string
		for _, p := range strings.Split(v, ",") {
			if p = strings.TrimSpace(p); p != "" {
				out = append(out, p)
			}
		}
		return out
	}
	return Gate(Input{
		GitConfigPath:           gitconfig,
		ExpectedInsteadOfPrefix: os.Getenv("BRIDGE_ENVASSERT_INSTEADOF"),
		EnvPassthrough:          split(os.Getenv("BRIDGE_ENVASSERT_PASSTHROUGH")),
		RequiredEnvFlags:        split(os.Getenv("BRIDGE_ENVASSERT_REQUIRED_FLAGS")),
		Repo:                    os.Getenv("BRIDGE_ENVASSERT_REPO"),
	})
}
