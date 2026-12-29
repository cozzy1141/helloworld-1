package main

import (
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/stickland1101/bridge/internal/smallfam"
)

const bridgeModule = "github.com/stickland1101/bridge"

// smallfamPlanReport is the production caller for internal/smallfam
// (decouple-5): it renders the deterministic merge plan for the
// branch/exec/session/relay small-package families. Plan only; Apply
// stays a separate reviewed step, nothing is force-merged.
func smallfamPlanReport(pkgs []smallfam.Pkg) string {
	res := smallfam.Plan(pkgs)
	var b strings.Builder
	fmt.Fprintf(&b, "smallfam-plan mergeable=%d blocked=%d net_delta=%d reached_20=%v shortfall=%d\n",
		len(res.Mergeable), len(res.Blocked), res.NetDelta, res.Reached20, res.Shortfall)
	for _, mv := range res.Mergeable {
		fmt.Fprintf(&b, "move %s -> %s\n", mv.Src, mv.Dst)
	}
	for _, bl := range res.Blocked {
		fmt.Fprintf(&b, "blocked %s -> %s reasons=%s\n",
			bl.Src, bl.Dst, strings.Join(bl.Reasons, ","))
	}
	return b.String()
}

// scanSmallfamPkgs reads <root>/internal/* packages (non-test .go files)
// into smallfam.Pkg rows: exports, module-relative imports, hard gates.
func scanSmallfamPkgs(root string) ([]smallfam.Pkg, error) {
	internal := filepath.Join(root, "internal")
	entries, err := os.ReadDir(internal)
	if err != nil {
		return nil, err
	}
	var pkgs []smallfam.Pkg
	for _, e := range entries {
		if !e.IsDir() {
			continue
		}
		dir := filepath.Join(internal, e.Name())
		files, err := os.ReadDir(dir)
		if err != nil {
			return nil, err
		}
		pkg := smallfam.Pkg{Path: "internal/" + e.Name(), Testdata: e.Name() == "testdata"}
		seen := false
		for _, f := range files {
			name := f.Name()
			if f.IsDir() || !strings.HasSuffix(name, ".go") ||
				strings.HasSuffix(name, "_test.go") {
				continue
			}
			seen = true
			raw, err := os.ReadFile(filepath.Join(dir, name))
			if err != nil {
				return nil, err
			}
			if strings.Contains(string(raw), "go:embed") {
				pkg.Embed = true
			}
			parsed, err := parser.ParseFile(token.NewFileSet(),
				filepath.Join(dir, name), raw, parser.SkipObjectResolution)
			if err != nil {
				return nil, err
			}
			if parsed.Name.Name == "main" {
				pkg.Main = true
			}
			for _, imp := range parsed.Imports {
				p := strings.Trim(imp.Path.Value, `"`)
				if rel, ok := strings.CutPrefix(p, bridgeModule+"/"); ok {
					pkg.Imports = append(pkg.Imports, rel)
				}
			}
			for _, decl := range parsed.Decls {
				switch d := decl.(type) {
				case *ast.FuncDecl:
					if d.Recv == nil && d.Name.Name == "init" {
						pkg.Init = true
					}
					if d.Recv == nil && ast.IsExported(d.Name.Name) {
						pkg.Exports = append(pkg.Exports, d.Name.Name)
					}
				case *ast.GenDecl:
					for _, spec := range d.Specs {
						switch s := spec.(type) {
						case *ast.TypeSpec:
							if ast.IsExported(s.Name.Name) {
								pkg.Exports = append(pkg.Exports, s.Name.Name)
							}
						case *ast.ValueSpec:
							for _, n := range s.Names {
								if ast.IsExported(n.Name) {
									pkg.Exports = append(pkg.Exports, n.Name)
								}
							}
						}
					}
				}
			}
		}
		if !seen {
			continue
		}
		slices.Sort(pkg.Exports)
		pkg.Exports = slices.Compact(pkg.Exports)
		slices.Sort(pkg.Imports)
		pkg.Imports = slices.Compact(pkg.Imports)
		pkgs = append(pkgs, pkg)
	}
	slices.SortFunc(pkgs, func(a, b smallfam.Pkg) int {
		return strings.Compare(a.Path, b.Path)
	})
	return pkgs, nil
}

func cmdSmallfamPlan(args []string) {
	root := "."
	if len(args) > 0 {
		root = args[0]
	}
	pkgs, err := scanSmallfamPkgs(root)
	if err != nil {
		fmt.Fprintln(os.Stderr, "smallfam-plan:", err)
		os.Exit(1)
	}
	fmt.Print(smallfamPlanReport(pkgs))
}
