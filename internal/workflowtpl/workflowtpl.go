// Package workflowtpl is the declarative red-green-blue workflow template:
// data layer only (intent/constraints/criteria snapshot in workflow.yaml),
// control flow stays a code state machine. Colors are machine-issued from
// the step definition; an executor's claimed color/report never signs.
package workflowtpl

import _ "embed"

//go:embed red-green-blue.yaml
var TemplateYAML []byte

type Step struct {
	ID    string   `yaml:"id"`
	Color string   `yaml:"color"`
	Gate  string   `yaml:"gate"`
	Next  []string `yaml:"next"`
}

type Definition struct {
	Format    int      `yaml:"format"`
	Name      string   `yaml:"name"`
	MaxRounds int      `yaml:"max_rounds"`
	Steps     []Step   `yaml:"steps"`
	Outcomes  []string `yaml:"outcomes"`
}

type Run struct {
	Step    string
	Round   int
	Outcome string // "", or terminal deliverable|blocked|unverified
}

func Parse([]byte) (Definition, error)          { return Definition{}, errStub }
func ValidateGraph(Definition) error            { return errStub }
func Pick(Definition, string) []Step            { return nil }
func Advance(Definition, Run, string) (Run, error) { return Run{}, errStub }
func CheckBreaker(Definition, int) bool         { return false }
func SignColor(Definition, string, string) (string, error) {
	return "", errStub
}
func ValidBlockedReason(string) bool { return false }
