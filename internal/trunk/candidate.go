package trunk

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

// GitRunner runs git with an optional isolated index and stdin. It exists so
// candidate construction is testable with a real git binary and no worktree
// mutation of the source repository.
type GitRunner interface {
	Run(ctx context.Context, dir string, env []string, stdin string, args ...string) (string, error)
}

// ExecGit runs the real git binary.
type ExecGit struct{}

// Run implements GitRunner.
func (ExecGit) Run(ctx context.Context, dir string, env []string, stdin string, args ...string) (string, error) {
	cmd := exec.CommandContext(ctx, "git", args...)
	cmd.Dir = dir
	if len(env) > 0 {
		cmd.Env = append(os.Environ(), env...)
	}
	if stdin != "" {
		cmd.Stdin = strings.NewReader(stdin)
	}
	out, err := cmd.CombinedOutput()
	if err != nil {
		return string(out), fmt.Errorf("git %s: %w: %s", strings.Join(args, " "), err, strings.TrimSpace(string(out)))
	}
	return strings.TrimSpace(string(out)), nil
}

// Candidate is a combined tree built from main tip plus ordered short
// branches, squashed one commit per change.
type Candidate struct {
	ParentSHA string          `json:"parent_sha"`
	HeadSHA   string          `json:"head_sha"`
	TreeHash  string          `json:"tree_hash"`
	Dir       string          `json:"dir"`
	Steps     []CandidateStep `json:"steps"`
	cleanup   func()
}

// CandidateStep is one change's squashed commit inside the candidate.
type CandidateStep struct {
	ChangeID string `json:"change_id"`
	HeadSHA  string `json:"head_sha"`
	TreeHash string `json:"tree_hash"`
}

// Cleanup removes the temporary candidate directory.
func (c *Candidate) Cleanup() {
	if c != nil && c.cleanup != nil {
		c.cleanup()
		c.cleanup = nil
	}
}

// CandidateOptions configures BuildCandidate.
type CandidateOptions struct {
	RepoDir  string
	MainRef  string
	Changes  []Change
	TempRoot string
}

// BuildCandidate combines each change's diff (against its merge-base with the
// main tip) into an isolated index, then materializes the final tree in a temp
// directory for the gate. It never touches the source worktree or index.
func BuildCandidate(ctx context.Context, git GitRunner, opts CandidateOptions) (Candidate, error) {
	if git == nil {
		return Candidate{}, fmt.Errorf("%w: git runner required", ErrInvalidInput)
	}
	repo := strings.TrimSpace(opts.RepoDir)
	if repo == "" {
		return Candidate{}, fmt.Errorf("%w: repo dir required", ErrInvalidInput)
	}
	abs, err := filepath.Abs(repo)
	if err != nil {
		return Candidate{}, err
	}
	if _, err := git.Run(ctx, abs, nil, "", "rev-parse", "--git-dir"); err != nil {
		return Candidate{}, fmt.Errorf("%w: not a git repository %s: %v", ErrInvalidInput, abs, err)
	}
	mainRef := strings.TrimSpace(opts.MainRef)
	if mainRef == "" {
		return Candidate{}, fmt.Errorf("%w: main ref required", ErrInvalidInput)
	}
	parent, err := git.Run(ctx, abs, nil, "", "rev-parse", "--verify", mainRef+"^{commit}")
	if err != nil {
		return Candidate{}, fmt.Errorf("%w: main ref %s: %v", ErrInvalidInput, mainRef, err)
	}
	if !isHexOID(parent) {
		return Candidate{}, fmt.Errorf("%w: main tip %q is not a non-zero hex OID", ErrInvalidInput, parent)
	}

	tmp, err := os.MkdirTemp(opts.TempRoot, "trunk-candidate-")
	if err != nil {
		return Candidate{}, err
	}
	cleanup := func() { _ = os.RemoveAll(tmp) }
	fail := func(err error) (Candidate, error) {
		cleanup()
		return Candidate{}, err
	}

	index := filepath.Join(tmp, "index")
	work := filepath.Join(tmp, "tree")
	if err := os.MkdirAll(work, 0o755); err != nil {
		return fail(err)
	}
	idxEnv := []string{"GIT_INDEX_FILE=" + index}
	commitEnv := append(append([]string{}, idxEnv...),
		"GIT_AUTHOR_NAME=trunk-gate", "GIT_AUTHOR_EMAIL=trunk-gate@stickland.local",
		"GIT_COMMITTER_NAME=trunk-gate", "GIT_COMMITTER_EMAIL=trunk-gate@stickland.local")

	if _, err := git.Run(ctx, abs, idxEnv, "", "read-tree", parent); err != nil {
		return fail(err)
	}
	prev := parent
	steps := make([]CandidateStep, 0, len(opts.Changes))
	for _, ch := range opts.Changes {
		if strings.TrimSpace(ch.ChangeID) == "" {
			return fail(fmt.Errorf("%w: change_id required", ErrInvalidInput))
		}
		headRef := firstNonEmpty(ch.HeadSHA, ch.Branch)
		if headRef == "" {
			return fail(fmt.Errorf("%w: change %s needs head_sha or branch", ErrInvalidInput, ch.ChangeID))
		}
		head, err := git.Run(ctx, abs, nil, "", "rev-parse", "--verify", headRef+"^{commit}")
		if err != nil {
			return fail(fmt.Errorf("%w: change %s ref %s: %v", ErrInvalidInput, ch.ChangeID, headRef, err))
		}
		if !isHexOID(head) {
			return fail(fmt.Errorf("%w: change %s head %q is not a non-zero hex OID", ErrInvalidInput, ch.ChangeID, head))
		}
		mb, err := git.Run(ctx, abs, nil, "", "merge-base", parent, head)
		if err != nil {
			return fail(fmt.Errorf("%w: change %s has no merge-base with %s: %v", ErrInvalidInput, ch.ChangeID, parent, err))
		}
		diff, err := git.Run(ctx, abs, nil, "", "diff", "--binary", mb, head)
		if err != nil {
			return fail(err)
		}
		if diff != "" {
			if _, err := git.Run(ctx, abs, idxEnv, diff+"\n", "apply", "--cached", "--whitespace=nowarn"); err != nil {
				return fail(fmt.Errorf("%w: change %s: %v", ErrCandidateConflict, ch.ChangeID, err))
			}
		}
		tree, err := git.Run(ctx, abs, idxEnv, "", "write-tree")
		if err != nil {
			return fail(err)
		}
		if !isHexOID(tree) {
			return fail(fmt.Errorf("%w: change %s tree %q is not a non-zero hex OID", ErrInvalidInput, ch.ChangeID, tree))
		}
		prev, err = git.Run(ctx, abs, commitEnv, "", "commit-tree", tree, "-p", prev, "-m", "trunk: "+ch.ChangeID)
		if err != nil {
			return fail(err)
		}
		steps = append(steps, CandidateStep{ChangeID: ch.ChangeID, HeadSHA: head, TreeHash: tree})
	}
	tree, err := git.Run(ctx, abs, idxEnv, "", "write-tree")
	if err != nil {
		return fail(err)
	}
	if _, err := git.Run(ctx, abs, idxEnv, "", "checkout-index", "--all", "--prefix="+work+string(os.PathSeparator)); err != nil {
		return fail(err)
	}
	return Candidate{
		ParentSHA: parent,
		HeadSHA:   prev,
		TreeHash:  tree,
		Dir:       work,
		Steps:     steps,
		cleanup:   cleanup,
	}, nil
}

// errIsConflict is kept small and explicit for callers that only need a bool.
func errIsConflict(err error) bool { return errors.Is(err, ErrCandidateConflict) }
