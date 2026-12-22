package trunk

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

// CommandRunner executes one real gate command (by default
// scripts/merge-gate.sh from the candidate tree) and preserves its rc/output
// verbatim for classification and evidence.
type CommandRunner struct {
	Label   string
	Path    string
	Args    []string
	Dir     string
	Timeout time.Duration
	Env     []string
}

// Name implements GateRunner.
func (r CommandRunner) Name() string {
	if n := strings.TrimSpace(r.Label); n != "" {
		return n
	}
	return filepath.Base(r.Path)
}

// Run implements GateRunner.
func (r CommandRunner) Run(ctx context.Context, req GateRequest) (GateRunResult, error) {
	path := strings.TrimSpace(r.Path)
	if path == "" {
		return GateRunResult{}, fmt.Errorf("%w: gate command path required", ErrInvalidInput)
	}
	dir := r.Dir
	if dir == "" {
		dir = req.Candidate.Dir
	}
	if dir == "" {
		return GateRunResult{}, fmt.Errorf("%w: gate working directory required", ErrInvalidInput)
	}
	runCtx := ctx
	cancel := func() {}
	if r.Timeout > 0 {
		runCtx, cancel = context.WithTimeout(ctx, r.Timeout)
	}
	defer cancel()
	cmd := exec.CommandContext(runCtx, path, r.Args...)
	cmd.Dir = dir
	if len(r.Env) > 0 {
		cmd.Env = append(os.Environ(), r.Env...)
	}
	start := time.Now()
	out, err := cmd.CombinedOutput()
	dur := time.Since(start).Milliseconds()
	rc := 0
	if err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			rc = exitErr.ExitCode()
		} else {
			return GateRunResult{
				Runner: r.Name(), RC: -1, Output: string(out) + "\n" + err.Error(),
				Command: strings.Join(append([]string{path}, r.Args...), " "), DurationMS: dur,
			}, fmt.Errorf("trunk: gate command %s: %w", path, err)
		}
	}
	return GateRunResult{
		Runner:     r.Name(),
		RC:         rc,
		Output:     string(out),
		Command:    strings.Join(append([]string{path}, r.Args...), " "),
		DurationMS: dur,
	}, nil
}
