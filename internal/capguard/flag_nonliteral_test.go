package capguard

import (
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// scanFixture writes src (a register() body) into a temp Go file,
// parses it and returns scanFlagDefaults violations for it. The
// fixture is only parsed, never compiled or run.
func scanFixture(t *testing.T, body string, allowed, allowedExpr map[string]bool) []string {
	t.Helper()
	src := "package fixture\n\n" +
		"import (\n\t\"flag\"\n\t\"time\"\n)\n\n" +
		"var fs = flag.NewFlagSet(\"fixture\", flag.ContinueOnError)\n" +
		"var name = \"max-sessions\"\n" +
		"var prefix = \"max-\"\n" +
		"const capName = \"cap\"\n" +
		"func nameOf() string { return \"max-jobs\" }\n" +
		"func envInt(key string, def int) int { return def }\n" +
		"type fixtureValue struct{}\n" +
		"func (fixtureValue) String() string { return \"\" }\n" +
		"func (fixtureValue) Set(string) error { return nil }\n" +
		"var v fixtureValue\n\n" +
		"func register() {\n" +
		"\tvar n int\n\tvar n64 int64\n\tvar u uint\n\tvar u64 uint64\n" +
		"\tvar s string\n\tvar b bool\n\tvar fl float64\n\tvar dur time.Duration\n" +
		body + "\n}\n"
	dir := t.TempDir()
	path := filepath.Join(dir, "fixture.go")
	if err := os.WriteFile(path, []byte(src), 0o644); err != nil {
		t.Fatalf("write fixture: %v", err)
	}
	fset := token.NewFileSet()
	f, err := parser.ParseFile(fset, path, nil, 0)
	if err != nil {
		t.Fatalf("parse fixture: %v\n%s", err, src)
	}
	return scanFlagDefaults(fset, "fixture.go", f, allowed, allowedExpr)
}

// TestFlagNonLiteralNameNonZeroDefault is the fail-first fixture for
// the evasion where a capacity flag hides behind a non-literal name
// (concatenation, variable, constant identifier, function call): the
// literal-name scan cannot tell whether it is a capacity flag, so a
// non-zero literal default must be reported and allowlisted with a
// reason instead of silently passing.
func TestFlagNonLiteralNameNonZeroDefault(t *testing.T) {
	positives := []struct {
		name string
		body string
		expr string // rendered name expression expected in the violation
	}{
		{"concat", `_ = flag.Int("max-"+"sessions", 2, "x")`, `"max-" + "sessions"`},
		{"variable", `_ = fs.Int(name, 2, "x")`, "name"},
		{"const ident", `_ = fs.Int64(capName, 2, "x")`, "capName"},
		{"func call", `_ = fs.Uint(nameOf(), 2, "x")`, "nameOf()"},
		{"uint64 var", `_ = fs.Uint64(prefix+"conns", 2, "x")`, `prefix + "conns"`},
		{"float64", `_ = fs.Float64(name, 1.5, "x")`, "name"},
		{"duration", `_ = fs.Duration(name, 5, "x")`, "name"},
		{"string", `_ = fs.String(name, "2", "x")`, "name"},
		{"bool", `_ = fs.Bool(name, true, "x")`, "name"},
		{"int var form", `fs.IntVar(&n, "max-"+"sessions", 2, "x")`, `"max-" + "sessions"`},
		{"int64 var form", `fs.Int64Var(&n64, name, 2, "x")`, "name"},
		{"uint var form", `fs.UintVar(&u, name, 2, "x")`, "name"},
		{"uint64 var form", `fs.Uint64Var(&u64, name, 2, "x")`, "name"},
		{"float64 var form", `fs.Float64Var(&fl, name, 2.5, "x")`, "name"},
		{"duration var form", `fs.DurationVar(&dur, name, 5, "x")`, "name"},
		{"string var form", `fs.StringVar(&s, name, "2", "x")`, "name"},
		{"bool var form", `fs.BoolVar(&b, name, true, "x")`, "name"},
	}
	for _, c := range positives {
		t.Run("positive/"+c.name, func(t *testing.T) {
			got := scanFixture(t, c.body, nil, nil)
			if len(got) != 1 {
				t.Fatalf("violations = %v, want exactly 1 (non-literal flag name %s with non-zero literal default must not pass silently)", got, c.expr)
			}
			for _, want := range []string{"fixture.go:", c.expr, "allowlist"} {
				if !strings.Contains(got[0], want) {
					t.Errorf("violation %q does not contain %q (want file:line, name expression text, allowlist hint)", got[0], want)
				}
			}
		})
	}

	negatives := []struct {
		name string
		body string
	}{
		{"literal non-capacity name", `_ = flag.Int("verbose-count", 2, "x")`},
		{"literal non-capacity string", `_ = flag.String("addr", ":8080", "x")`},
		{"literal non-capacity bool", `_ = flag.Bool("json", true, "x")`},
		{"non-literal name zero default", `_ = fs.Int(name, 0, "x")`},
		{"non-literal name float zero", `_ = fs.Float64(name, 0.0, "x")`},
		{"non-literal name empty string", `_ = fs.String(name, "", "x")`},
		{"non-literal name false", `_ = fs.Bool(name, false, "x")`},
		{"non-literal name env default", `_ = fs.Int(name, envInt("MAX_SESSIONS", 2), "x")`},
		{"non-literal name duration expr default", `_ = fs.Duration(name, 5*time.Second, "x")`},
		{"capacity literal zero", `_ = flag.Int("max-sessions", 0, "x")`},
		{"var no default arg", `fs.Var(&v, name, "x")`},
	}
	for _, c := range negatives {
		t.Run("negative/"+c.name, func(t *testing.T) {
			if got := scanFixture(t, c.body, nil, nil); len(got) != 0 {
				t.Errorf("violations = %v, want none", got)
			}
		})
	}
}

// TestFlagNonLiteralNameAllowlist pins the exemption path: an
// allowlisted (file, name-expression) pair passes, and the existing
// literal-name allowlist semantics are unchanged.
func TestFlagNonLiteralNameAllowlist(t *testing.T) {
	body := `_ = flag.Int("max-"+"sessions", 2, "x")`
	allowedExpr := map[string]bool{`fixture.go` + "\x00" + `"max-" + "sessions"`: true}
	if got := scanFixture(t, body, nil, allowedExpr); len(got) != 0 {
		t.Errorf("allowlisted name expression: violations = %v, want none", got)
	}
	// A different expression in the same file is not exempted.
	other := map[string]bool{"fixture.go\x00name": true}
	if got := scanFixture(t, body, nil, other); len(got) != 1 {
		t.Errorf("unrelated allowlist entry: violations = %v, want exactly 1", got)
	}

	// Existing literal-name semantics: capacity name with non-zero
	// or non-literal default is red unless allowlisted by name.
	if got := scanFixture(t, `_ = flag.Int("max-sessions", 2, "x")`, nil, nil); len(got) != 1 {
		t.Errorf("capacity literal non-zero: violations = %v, want exactly 1", got)
	}
	if got := scanFixture(t, `_ = flag.Int("max-sessions", envInt("MAX_SESSIONS", 0), "x")`, nil, nil); len(got) != 1 {
		t.Errorf("capacity literal non-literal default: violations = %v, want exactly 1", got)
	}
	allowed := map[string]bool{"fixture.go\x00max-sessions": true}
	if got := scanFixture(t, `_ = flag.Int("max-sessions", 2, "x")`, allowed, nil); len(got) != 0 {
		t.Errorf("allowlisted capacity literal: violations = %v, want none", got)
	}
}
