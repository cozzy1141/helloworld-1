// Package mountguard validates flexible-mount specs before any mount
// syscall runs: absolute cleaned paths, no traversal out of the allowed
// source roots (symlinks resolved), no system-directory targets, no
// recursive source/target nesting, and an idempotency decision against
// already-mounted entries. It performs no mounts itself.
package mountguard

import (
	"fmt"
	"path/filepath"
	"strings"
)

type Spec struct {
	Source   string
	Target   string
	ReadOnly bool
}

type Action int

const (
	ActionMount Action = iota
	ActionNoop
	ActionConflict
)

func (a Action) String() string {
	switch a {
	case ActionMount:
		return "mount"
	case ActionNoop:
		return "noop"
	case ActionConflict:
		return "conflict"
	}
	return fmt.Sprintf("action(%d)", int(a))
}

// systemTargets may never be a mount target or live under one.
var systemTargets = []string{"/proc", "/sys", "/dev"}

// under reports whether p equals root or lives beneath it, segment-wise
// (so /work2 is not under /work).
func under(p, root string) bool {
	if p == root {
		return true
	}
	return strings.HasPrefix(p, strings.TrimSuffix(root, "/")+"/")
}

func cleanAbs(field, p string) (string, error) {
	if p == "" {
		return "", fmt.Errorf("mountguard: %s is empty", field)
	}
	if strings.ContainsRune(p, 0) {
		return "", fmt.Errorf("mountguard: %s contains NUL", field)
	}
	if strings.Contains(p, `\`) {
		return "", fmt.Errorf("mountguard: %s %q is not a unix path", field, p)
	}
	if !filepath.IsAbs(p) {
		return "", fmt.Errorf("mountguard: %s %q is not absolute", field, p)
	}
	return filepath.Clean(p), nil
}

// resolveExisting resolves symlinks for the longest existing prefix of p
// and re-appends the non-existing tail, so a symlinked component cannot
// smuggle the path out of an allowed root.
func resolveExisting(p string) string {
	if resolved, err := filepath.EvalSymlinks(p); err == nil {
		return resolved
	}
	parent := filepath.Dir(p)
	if parent == p {
		return p
	}
	return filepath.Join(resolveExisting(parent), filepath.Base(p))
}

// Validate cleans spec and enforces the mount rules. allowedRoots, when
// non-empty, bounds Source (after symlink resolution); nil means any
// absolute source. The returned Spec carries cleaned/resolved paths and
// is the only form callers should mount or record.
func Validate(spec Spec, allowedRoots []string) (Spec, error) {
	src, err := cleanAbs("source", spec.Source)
	if err != nil {
		return Spec{}, err
	}
	dst, err := cleanAbs("target", spec.Target)
	if err != nil {
		return Spec{}, err
	}
	src = resolveExisting(src)
	dst = resolveExisting(dst)
	if dst == "/" {
		return Spec{}, fmt.Errorf("mountguard: target must not be /")
	}
	for _, sys := range systemTargets {
		if under(dst, sys) {
			return Spec{}, fmt.Errorf("mountguard: target %q is under system dir %s", dst, sys)
		}
	}
	if len(allowedRoots) > 0 {
		ok := false
		for _, root := range allowedRoots {
			r, err := cleanAbs("allowed root", root)
			if err != nil {
				return Spec{}, err
			}
			if under(src, resolveExisting(r)) {
				ok = true
				break
			}
		}
		if !ok {
			return Spec{}, fmt.Errorf("mountguard: source %q escapes allowed roots %v", src, allowedRoots)
		}
	}
	if under(dst, src) || under(src, dst) {
		return Spec{}, fmt.Errorf("mountguard: source %q and target %q nest recursively", src, dst)
	}
	return Spec{Source: src, Target: dst, ReadOnly: spec.ReadOnly}, nil
}

// Decide is the idempotency guard: re-requesting an identical mount
// (after cleaning) is a noop, the same target with a different source or
// read-only flag is a conflict the caller must surface rather than stack
// a second mount over, anything else may mount. The spec is validated
// (without root bounds; callers needing bounds run Validate first) and
// existing entries are compared in cleaned form.
func Decide(spec Spec, existing []Spec) (Action, error) {
	want, err := Validate(spec, nil)
	if err != nil {
		return ActionConflict, err
	}
	for _, e := range existing {
		es, err1 := cleanAbs("existing source", e.Source)
		et, err2 := cleanAbs("existing target", e.Target)
		if err1 != nil || err2 != nil {
			continue // unparseable record cannot match; caller reconciles separately
		}
		if resolveExisting(et) != want.Target {
			continue
		}
		if resolveExisting(es) == want.Source && e.ReadOnly == want.ReadOnly {
			return ActionNoop, nil
		}
		return ActionConflict, nil
	}
	return ActionMount, nil
}
