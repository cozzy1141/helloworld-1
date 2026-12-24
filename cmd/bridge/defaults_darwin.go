//go:build darwin

package main

import (
	"os"
	"path/filepath"
	"strings"
)

// macOS resident executor: no /work lease root and no POSIX-default roots.
// Work lives under the user's home (launchd service account), temp is the
// per-user $TMPDIR; child-home stays under the first root so /v1/fs and
// exec root checks cover pi config/session dirs, same contract as
// Linux /work/.home and Windows C:\work\.home.
func darwinWorkDir() string {
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return filepath.Join(os.TempDir(), "bridge-work")
	}
	return filepath.Join(home, "work")
}

func defaultRootsFlag() string {
	return strings.Join([]string{darwinWorkDir(), os.TempDir()}, ",")
}

func defaultChildHomeFlag() string { return filepath.Join(darwinWorkDir(), ".home") }

func defaultAgentWorkDir() string { return darwinWorkDir() }
