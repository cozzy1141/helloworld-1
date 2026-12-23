package main

import (
	"context"
	"fmt"
	"strings"

	"github.com/stickland1101/bridge/internal/trunk"
)

// trunkLandEnv copies only the two closed-by-default land switches into the
// decision request. It deliberately does not pass the rest of the process
// environment (credentials, broker tokens) into the land record.
func trunkLandEnv(getenv func(string) string) map[string]string {
	if getenv == nil {
		return nil
	}
	env := make(map[string]string, 2)
	for _, key := range []string{trunk.EnvTrunkLandEnabled, trunk.EnvTrunkLandReal} {
		if v := strings.TrimSpace(getenv(key)); v != "" {
			env[key] = v
		}
	}
	return env
}

// trunkLandPushArmed is the CLI escape hatch: the push capability is only
// handed to DecideLand when the operator flag is on AND the gate is running
// against main. A trunk gate run against beta stays shadow-only even if the env
// switches are set.
func trunkLandPushArmed(flag bool, mainRef string) bool {
	if !flag {
		return false
	}
	switch strings.TrimSpace(mainRef) {
	case "main", "refs/heads/main":
		return true
	default:
		return false
	}
}

func isHexLandOID(s string) bool {
	if len(s) != 40 {
		return false
	}
	for _, r := range s {
		switch {
		case r >= '0' && r <= '9', r >= 'a' && r <= 'f', r >= 'A' && r <= 'F':
		default:
			return false
		}
	}
	return true
}

// trunkLandPush returns the only remote-writing capability used by the
// composite gate. It is nil unless armed, it accepts only the whitelisted
// logical repo and refs/heads/main, and it verifies the remote tip after the
// force-with-lease push.
func trunkLandPush(git trunk.GitRunner, repoDir, remote, logicalRepo string, armed bool) trunk.PushFunc {
	if !armed || git == nil {
		return nil
	}
	remote = strings.TrimSpace(remote)
	if remote == "" {
		remote = "origin"
	}
	return func(ctx context.Context, repo, ref, oldSHA, newSHA string) error {
		if repo != logicalRepo {
			return fmt.Errorf("land push repo %q is not whitelisted %q", repo, logicalRepo)
		}
		if ref != "refs/heads/main" {
			return fmt.Errorf("land push only allows refs/heads/main, got %q", ref)
		}
		if !isHexLandOID(oldSHA) || !isHexLandOID(newSHA) || oldSHA == newSHA {
			return fmt.Errorf("invalid land push coordinates old=%q new=%q", oldSHA, newSHA)
		}
		if _, err := git.Run(ctx, repoDir, nil, "",
			"push", "--porcelain", "--no-follow-tags",
			"--force-with-lease="+ref+":"+oldSHA, remote, newSHA+":"+ref); err != nil {
			return fmt.Errorf("land push rejected: %w", err)
		}
		out, err := git.Run(ctx, repoDir, nil, "", "ls-remote", remote, ref)
		if err != nil {
			return fmt.Errorf("land push readback: %w", err)
		}
		fields := strings.Fields(out)
		if len(fields) == 0 || fields[0] != newSHA {
			return fmt.Errorf("land push readback %q does not match %s", strings.TrimSpace(out), newSHA)
		}
		return nil
	}
}
