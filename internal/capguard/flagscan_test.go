package capguard

import (
	"bytes"
	"fmt"
	"go/ast"
	"go/printer"
	"go/token"
	"strconv"
	"strings"
)

// flagDefKind is the literal shape a flag registration's default
// argument takes, used to decide "zero" vs "non-zero" literal.
type flagDefKind int

const (
	flagDefInt flagDefKind = iota
	flagDefFloat
	flagDefString
	flagDefBool
)

// flagCallSpec locates the name and default arguments of a flag
// registration call. Plain forms are (name, default, usage); the
// *Var forms are (ptr, name, default, usage). flag.Var /
// (*FlagSet).Var (value, name, usage) carries no default argument,
// so there is no baked-in default to guard and it is not scanned.
type flagCallSpec struct {
	nameIdx int
	defIdx  int
	arity   int
	kind    flagDefKind
}

var flagCallSpecs = map[string]flagCallSpec{
	"Int":         {0, 1, 3, flagDefInt},
	"Int64":       {0, 1, 3, flagDefInt},
	"Uint":        {0, 1, 3, flagDefInt},
	"Uint64":      {0, 1, 3, flagDefInt},
	"Duration":    {0, 1, 3, flagDefInt},
	"Float64":     {0, 1, 3, flagDefFloat},
	"String":      {0, 1, 3, flagDefString},
	"Bool":        {0, 1, 3, flagDefBool},
	"IntVar":      {1, 2, 4, flagDefInt},
	"Int64Var":    {1, 2, 4, flagDefInt},
	"UintVar":     {1, 2, 4, flagDefInt},
	"Uint64Var":   {1, 2, 4, flagDefInt},
	"DurationVar": {1, 2, 4, flagDefInt},
	"Float64Var":  {1, 2, 4, flagDefFloat},
	"StringVar":   {1, 2, 4, flagDefString},
	"BoolVar":     {1, 2, 4, flagDefBool},
}

// scanFlagDefaults AST-scans one parsed file for flag definitions
// that violate the "capacity flag default must be the literal 0"
// rule and returns one violation string per offence (empty = clean).
// rel is the repo-relative path used in messages and allowlist keys.
//
// Literal capacity names (capacityFlagName) must default to the
// literal zero value; a non-literal default is also a violation, so
// the author either writes an explicit 0 or allowlists it with a
// registry-asserted semantic default. Literal non-capacity names
// are never reported.
//
// A non-literal name (concatenation, variable, constant identifier,
// function call, ...) cannot be classified, so it must not smuggle
// a baked-in ceiling past the literal-name scan: with a non-zero
// literal default it is a violation unless allowlisted. A zero
// literal default and a non-literal default (e.g. an env lookup)
// are not reported for non-literal names.
//
// allowed keys are rel+"\x00"+flagName (flagAllowlist semantics);
// allowedExpr keys are rel+"\x00"+nameExpressionText, the rendered
// name expression exactly as printed in the violation
// (flagExprAllowlist semantics).
func scanFlagDefaults(fset *token.FileSet, rel string, f *ast.File, allowed, allowedExpr map[string]bool) []string {
	var violations []string
	ast.Inspect(f, func(n ast.Node) bool {
		call, ok := n.(*ast.CallExpr)
		if !ok {
			return true
		}
		sel, ok := call.Fun.(*ast.SelectorExpr)
		if !ok {
			return true
		}
		spec, ok := flagCallSpecs[sel.Sel.Name]
		if !ok || len(call.Args) != spec.arity {
			return true
		}
		pos := fset.Position(call.Pos())
		nameExpr := unwrapParen(call.Args[spec.nameIdx])
		defExpr := call.Args[spec.defIdx]

		nameLit, isLit := nameExpr.(*ast.BasicLit)
		if !isLit || nameLit.Kind != token.STRING {
			// Non-literal name: only a non-zero literal default
			// is reported; zero and non-literal defaults pass.
			if !isNonZeroLiteralDefault(defExpr, spec.kind) {
				return true
			}
			exprText := renderExpr(fset, nameExpr)
			if allowedExpr[rel+"\x00"+exprText] {
				return true
			}
			violations = append(violations, fmt.Sprintf(
				"%s:%d: flag name is not a string literal (%s) with non-zero literal default %s: cannot verify it is not a capacity flag; use a literal name (capacity defaults must be 0 = unlimited), set the default to the zero value, or add a flagExprAllowlist entry for this file and name expression with a reason and review trigger (allowlist)",
				rel, pos.Line, exprText, renderExpr(fset, unwrapParen(defExpr))))
			return true
		}

		name, uerr := strconv.Unquote(nameLit.Value)
		if uerr != nil || !capacityFlagName.MatchString(name) {
			return true
		}
		if allowed[rel+"\x00"+name] {
			return true
		}
		if isZeroLiteralDefault(defExpr, spec.kind) {
			return true
		}
		if isNonZeroLiteralDefault(defExpr, spec.kind) {
			violations = append(violations, fmt.Sprintf("%s:%d: capacity flag -%s default = %s, want 0 (0 = unlimited)", rel, pos.Line, name, renderExpr(fset, unwrapParen(defExpr))))
			return true
		}
		violations = append(violations, fmt.Sprintf("%s:%d: capacity flag -%s default is not the literal 0 (non-literal defaults must be allowlisted with a registry-asserted semantic default)", rel, pos.Line, name))
		return true
	})
	return violations
}

func unwrapParen(e ast.Expr) ast.Expr {
	for {
		p, ok := e.(*ast.ParenExpr)
		if !ok {
			return e
		}
		e = p.X
	}
}

func renderExpr(fset *token.FileSet, e ast.Expr) string {
	var buf bytes.Buffer
	if err := printer.Fprint(&buf, fset, e); err != nil {
		return fmt.Sprintf("%T", e)
	}
	return buf.String()
}

// literalDefault classifies a default expression: isLit reports
// whether it is a literal of the expected shape (parentheses and a
// unary sign on numbers included), nonZero whether that literal is
// not the zero value. A non-literal expression (env lookup, call,
// arithmetic such as 5*time.Second, identifier) is neither.
func literalDefault(e ast.Expr, kind flagDefKind) (isLit, nonZero bool) {
	e = unwrapParen(e)
	if u, ok := e.(*ast.UnaryExpr); ok && (u.Op == token.SUB || u.Op == token.ADD) {
		if kind != flagDefInt && kind != flagDefFloat {
			return false, false
		}
		isLit, nonZero = literalDefault(u.X, kind)
		return isLit, nonZero
	}
	switch kind {
	case flagDefBool:
		id, ok := e.(*ast.Ident)
		if !ok || (id.Name != "true" && id.Name != "false") {
			return false, false
		}
		return true, id.Name == "true"
	case flagDefString:
		lit, ok := e.(*ast.BasicLit)
		if !ok || lit.Kind != token.STRING {
			return false, false
		}
		v, err := strconv.Unquote(lit.Value)
		if err != nil {
			return true, lit.Value != `""`
		}
		return true, v != ""
	case flagDefFloat:
		lit, ok := e.(*ast.BasicLit)
		if !ok || (lit.Kind != token.FLOAT && lit.Kind != token.INT) {
			return false, false
		}
		v, err := strconv.ParseFloat(strings.ReplaceAll(lit.Value, "_", ""), 64)
		if err != nil {
			// Unparseable numeric literal: non-zero iff it has a
			// non-zero digit (e.g. a huge integer literal).
			return true, strings.ContainsAny(lit.Value, "123456789")
		}
		return true, v != 0
	default: // flagDefInt, including Duration nanosecond literals
		lit, ok := e.(*ast.BasicLit)
		if !ok || lit.Kind != token.INT {
			return false, false
		}
		v, err := strconv.ParseInt(lit.Value, 0, 64)
		if err != nil {
			if uv, uerr := strconv.ParseUint(lit.Value, 0, 64); uerr == nil {
				return true, uv != 0
			}
			return true, strings.ContainsAny(lit.Value, "123456789abcdefABCDEF")
		}
		return true, v != 0
	}
}

func isZeroLiteralDefault(e ast.Expr, kind flagDefKind) bool {
	isLit, nonZero := literalDefault(e, kind)
	return isLit && !nonZero
}

func isNonZeroLiteralDefault(e ast.Expr, kind flagDefKind) bool {
	isLit, nonZero := literalDefault(e, kind)
	return isLit && nonZero
}
