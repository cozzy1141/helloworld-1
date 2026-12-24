package capguard

import (
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"testing"

	"github.com/stickland1101/bridge/internal/dynconc"
	"github.com/stickland1101/bridge/internal/executor"
	"github.com/stickland1101/bridge/internal/lanequeue"
	"github.com/stickland1101/bridge/internal/relay"
	"github.com/stickland1101/bridge/internal/sched"
)

// repoRoot locates the repository root relative to this file
// (internal/capguard/), so the guard works from any cwd and in any
// worktree without network or environment setup.
func repoRoot(t *testing.T) string {
	t.Helper()
	_, file, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("runtime.Caller failed; cannot locate repo root")
	}
	return filepath.Clean(filepath.Join(filepath.Dir(file), "..", ".."))
}

// TestRegistryDefaultsZero is the semantic registry: every
// bridge-invented concurrency/capacity ceiling, asserted at its
// default-construction API, must be 0 (unlimited). Water marks
// (Baseline/Min/Target/Desired) and external measured limits
// (SubqLimit/DS2Limit) are intentionally absent; see capguard.go.
func TestRegistryDefaultsZero(t *testing.T) {
	dyn := dynconc.DefaultPolicy()
	slot := lanequeue.DefaultSlotPolicy()
	sp := sched.DefaultPolicy()

	dynamicCapacity := int64(0)
	if sp.Dynamic != nil {
		dynamicCapacity = int64(sp.Dynamic.Capacity)
	}

	cases := []struct {
		name string
		got  int64
	}{
		{"dynconc.DefaultPolicy.HardMax", int64(dyn.HardMax)},
		{"dynconc.DefaultPolicy.UserMax", int64(dyn.UserMax)},
		{"lanequeue.DefaultSlotPolicy.HardMax", int64(slot.HardMax)},
		{"lanequeue.DefaultHardMaxSlots", int64(lanequeue.DefaultHardMaxSlots)},
		{"sched.DefaultPolicy.Local.MaxLocalCLI", int64(sp.Local.MaxLocalCLI)},
		{"sched.DefaultPolicy.Local.MaxLocalMB", sp.Local.MaxLocalMB},
		{"sched.DefaultPolicy.Local.MaxLocalAdapters", int64(sp.Local.MaxLocalAdapters)},
		{"sched.DefaultPolicy.Dynamic.Capacity", dynamicCapacity},
		{"sched.DefaultPolicy.Colab.ReserveSlots", int64(sp.Colab.ReserveSlots)},
		{"sched.DefaultPolicy.Kaggle.ReserveSlots", int64(sp.Kaggle.ReserveSlots)},
		{"sched.DefaultPolicy.ModelScope.ReserveSlots", int64(sp.ModelScope.ReserveSlots)},
		{"relay.DefaultMaxConns", int64(relay.DefaultMaxConns)},
	}
	for _, c := range cases {
		if c.got != 0 {
			t.Errorf("%s = %d, want 0 (0 = unlimited; a positive default is a self-imposed finite cap)", c.name, c.got)
		}
	}
	if sp.Local.MaxLocalCPUCores != 0 {
		t.Errorf("sched.DefaultPolicy.Local.MaxLocalCPUCores = %v, want 0 (0 = unlimited)", sp.Local.MaxLocalCPUCores)
	}

	// Executor onboard with zero-value options must produce an
	// unlimited policy: max_concurrent=0 and sessions.max=0.
	plan, err := executor.PlanOnboard(executor.OnboardOptions{Provider: "capguard", Name: "capguard-probe"}, nil)
	if err != nil {
		t.Fatalf("executor.PlanOnboard zero-value options: %v", err)
	}
	if plan.Policy.MaxConcurrent != 0 {
		t.Errorf("executor onboard zero-value Policy.MaxConcurrent = %d, want 0 (0 = unlimited)", plan.Policy.MaxConcurrent)
	}
	if plan.Policy.Sessions.Max != 0 {
		t.Errorf("executor onboard zero-value Policy.Sessions.Max = %d, want 0 (0 = unlimited)", plan.Policy.Sessions.Max)
	}
}

// capacityFlagName matches flag names that declare a concurrency /
// capacity ceiling. sync-max-mb is included: a baked-in workspace
// size ceiling blocks spawns exactly like a session cap did.
var capacityFlagName = regexp.MustCompile(`^(max-(jobs|sessions|concurrent|conns|batch)|cap|sync-max-mb)$`)

// TestFlagDefaultsZero AST-scans cmd/ and internal/ (non-test .go)
// for flag definitions of capacity flags and requires the default to
// be the literal 0. A non-literal default expression is also red:
// it forces the author to either write an explicit 0 or add an
// allowlist entry whose semantic default the registry asserts.
func TestFlagDefaultsZero(t *testing.T) {
	root := repoRoot(t)
	allowed := map[string]bool{}
	for _, e := range flagAllowlist {
		allowed[e.File+"\x00"+e.Flag] = true
	}

	fset := token.NewFileSet()
	for _, dir := range []string{"cmd", "internal"} {
		err := filepath.WalkDir(filepath.Join(root, dir), func(path string, d os.DirEntry, err error) error {
			if err != nil {
				return err
			}
			if d.IsDir() || !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
				return nil
			}
			rel, _ := filepath.Rel(root, path)
			rel = filepath.ToSlash(rel)
			f, perr := parser.ParseFile(fset, path, nil, 0)
			if perr != nil {
				t.Errorf("parse %s: %v", rel, perr)
				return nil
			}
			ast.Inspect(f, func(n ast.Node) bool {
				call, ok := n.(*ast.CallExpr)
				if !ok {
					return true
				}
				sel, ok := call.Fun.(*ast.SelectorExpr)
				if !ok {
					return true
				}
				// Int/Int64/Uint/Uint64: (name, default, usage).
				// IntVar/...: (ptr, name, default, usage).
				nameIdx, defIdx := -1, -1
				switch sel.Sel.Name {
				case "Int", "Int64", "Uint", "Uint64":
					nameIdx, defIdx = 0, 1
				case "IntVar", "Int64Var", "UintVar", "Uint64Var":
					nameIdx, defIdx = 1, 2
				default:
					return true
				}
				if len(call.Args) <= defIdx {
					return true
				}
				nameLit, ok := call.Args[nameIdx].(*ast.BasicLit)
				if !ok || nameLit.Kind != token.STRING {
					return true
				}
				name, uerr := strconv.Unquote(nameLit.Value)
				if uerr != nil || !capacityFlagName.MatchString(name) {
					return true
				}
				if allowed[rel+"\x00"+name] {
					return true
				}
				pos := fset.Position(call.Pos())
				def := call.Args[defIdx]
				lit, ok := def.(*ast.BasicLit)
				if !ok || lit.Kind != token.INT {
					t.Errorf("%s:%d: capacity flag -%s default is not the literal 0 (non-literal defaults must be allowlisted with a registry-asserted semantic default)", rel, pos.Line, name)
					return true
				}
				v, verr := strconv.ParseInt(lit.Value, 0, 64)
				if verr != nil || v != 0 {
					t.Errorf("%s:%d: capacity flag -%s default = %s, want 0 (0 = unlimited)", rel, pos.Line, name, lit.Value)
				}
				return true
			})
			return nil
		})
		if err != nil {
			t.Fatalf("walk %s: %v", dir, err)
		}
	}
}

var (
	bridgeMaxAssign  = regexp.MustCompile(`\b(BRIDGE_MAX_[A-Z_]+)=([1-9][0-9]*)`)
	maxConcurrentSet = regexp.MustCompile(`\bmax_concurrent\s*[:=]\s*([1-9][0-9]*)`)
)

// TestDeployTemplatesZero scans deploy templates (*.example and
// entrypoint/install scripts) for baked-in positive capacity values.
// scripts/acceptance-* fixtures are out of scope by construction
// (only deploy/ is walked); see capguard.go for the allowlists.
func TestDeployTemplatesZero(t *testing.T) {
	root := repoRoot(t)
	allowedVars := map[string]bool{}
	for _, e := range templateVarAllowlist {
		allowedVars[e.Var] = true
	}
	allowedPaths := map[string]bool{}
	for _, e := range templatePathAllowlist {
		allowedPaths[e.Path] = true
	}

	err := filepath.WalkDir(filepath.Join(root, "deploy"), func(path string, d os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			return nil
		}
		base := d.Name()
		isTemplate := strings.HasSuffix(base, ".example") ||
			strings.Contains(base, "entrypoint") ||
			(strings.HasPrefix(base, "install") && strings.HasSuffix(base, ".sh"))
		if !isTemplate {
			return nil
		}
		rel, _ := filepath.Rel(root, path)
		rel = filepath.ToSlash(rel)
		if allowedPaths[rel] {
			return nil
		}
		data, rerr := os.ReadFile(path)
		if rerr != nil {
			t.Errorf("read %s: %v", rel, rerr)
			return nil
		}
		for i, line := range strings.Split(string(data), "\n") {
			for _, m := range bridgeMaxAssign.FindAllStringSubmatch(line, -1) {
				if allowedVars[m[1]] {
					continue
				}
				t.Errorf("%s:%d: %s=%s in deploy template, want 0 (0 = unlimited)", rel, i+1, m[1], m[2])
			}
			for _, m := range maxConcurrentSet.FindAllStringSubmatch(line, -1) {
				t.Errorf("%s:%d: max_concurrent=%s in deploy template, want 0 (0 = unlimited)", rel, i+1, m[1])
			}
		}
		return nil
	})
	if err != nil {
		t.Fatalf("walk deploy: %v", err)
	}
}

// TestDashDevConcDefaultZero pins the dash enroll form's concurrency
// input: its shipped default value must be 0 (unlimited). This is
// the injection point that motivated capguard: value="2" silently
// capped every executor enrolled through the UI at 2.
func TestDashDevConcDefaultZero(t *testing.T) {
	root := repoRoot(t)
	data, err := os.ReadFile(filepath.Join(root, "internal", "dash", "page.go"))
	if err != nil {
		t.Fatalf("read internal/dash/page.go: %v", err)
	}
	src := string(data)
	idx := strings.Index(src, `id="devConc"`)
	if idx < 0 {
		t.Fatal(`internal/dash/page.go: devConc input not found (id="devConc"); if the enroll form moved, update capguard to scan its new home`)
	}
	// The input tag spans from the '<input' before devConc to the
	// next '>'; attribute order inside the tag is not assumed.
	start := strings.LastIndex(src[:idx], "<input")
	end := strings.Index(src[idx:], ">")
	if start < 0 || end < 0 {
		t.Fatal("internal/dash/page.go: cannot delimit devConc input tag")
	}
	tag := src[start : idx+end+1]
	m := regexp.MustCompile(`\bvalue="([0-9]+)"`).FindStringSubmatch(tag)
	if m == nil {
		t.Fatalf("internal/dash/page.go: devConc input has no numeric value attribute: %s", tag)
	}
	if m[1] != "0" {
		t.Errorf("internal/dash/page.go: devConc=%s, want devConc=0 (0 = unlimited; a positive shipped default caps every UI-enrolled executor)", m[1])
	}
}
