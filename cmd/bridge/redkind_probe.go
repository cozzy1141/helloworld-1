package main

import (
	"fmt"

	"github.com/stickland1101/bridge/internal/redkind"
)

// redkindProbeReport is the tdd-rigor-2 production probe: built-in
// fixtures really call redkind.Classify for each red kind plus green,
// so the deployed binary proves the classifier wiring on the true row.
// ok=true only when every fixture lands on its expected kind and only
// the assertion fixture is freezable.
func redkindProbeReport() string {
	assertion := redkind.Classify("--- FAIL: TestProbe (0.00s)\n    probe_test.go:1: expected 1 got 2", 1)
	compile := redkind.Classify("./probe.go:1:2: undefined: missingSymbol", 1)
	env := redkind.Classify("dial tcp 127.0.0.1:1: connection refused", 1)
	green := redkind.Classify("--- FAIL: TestProbe", 0)
	ok := assertion.Kind == "assertion" && assertion.Freezable &&
		compile.Kind == "compile" && !compile.Freezable &&
		env.Kind == "env" && !env.Freezable &&
		green.Kind == "green" && !green.Freezable
	return fmt.Sprintf("redkind-probe assertion=%s compile=%s env=%s green=%s ok=%v",
		assertion.Kind, compile.Kind, env.Kind, green.Kind, ok)
}
