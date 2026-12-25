package envassert

import (
	"strings"
	"testing"

	"github.com/stickland1101/bridge/internal/laneqsink"
)

func TestGateAdapterBlocksAndPasses(t *testing.T) {
	in := goodInput(t)
	gate := Gate(in)
	req := laneqsink.EnvGateRequest{Workdir: "/work/bridge", FolderID: 74, Project: "bridge",
		Provider: "cpa", Model: "deepseek-v4.1-flash", SettingsPaths: in.SettingsPaths}
	if ok, detail := gate(req); !ok {
		t.Fatalf("good gate blocked: %s", detail)
	}
	req.Model = "other-model"
	ok, detail := gate(req)
	if ok || !strings.Contains(detail, "provider_model=FAIL") {
		t.Fatalf("bad gate ok=%v detail=%s", ok, detail)
	}
}

func TestGateFromEnvOptIn(t *testing.T) {
	t.Setenv("BRIDGE_ENVASSERT", "")
	if GateFromEnv() != nil {
		t.Fatal("gate must be nil by default (opt-in)")
	}
	t.Setenv("BRIDGE_ENVASSERT", "1")
	if GateFromEnv() == nil {
		t.Fatal("gate must be set when BRIDGE_ENVASSERT=1")
	}
}
