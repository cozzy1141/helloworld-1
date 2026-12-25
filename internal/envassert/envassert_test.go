package envassert

import (
	"os"
	"path/filepath"
	"testing"
)

func write(t *testing.T, dir, name, body string) string {
	t.Helper()
	p := filepath.Join(dir, name)
	if err := os.WriteFile(p, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	return p
}

func goodInput(t *testing.T) Input {
	dir := t.TempDir()
	s := `{"defaultProvider":"cpa","defaultModel":"deepseek-v4.1-flash"}`
	return Input{
		ExpectedProvider: "cpa", ExpectedModel: "deepseek-v4.1-flash",
		SettingsPaths:   []string{write(t, dir, "a.json", s), write(t, dir, "b.json", s)},
		GitConfigPath:   write(t, dir, "gitconfig", "[url \"https://code.stickland.top/\"]\n\tinsteadOf = https://github.com/\n"),
		ExpectedInsteadOfPrefix: "https://github.com/",
		EnvPassthrough:  []string{"HOME", "BRIDGE_CRED_DIRECT_FETCH"},
		RequiredEnvFlags: []string{"BRIDGE_CRED_DIRECT_FETCH"},
		Workdir: "/work/bridge", FolderID: 74, Repo: "stickland1101/bridge",
	}
}

func TestEnvAssertAllPass(t *testing.T) {
	r := Check(goodInput(t))
	if !r.CanDispatch || len(r.Checks) != 5 {
		t.Fatalf("want dispatchable 5 checks: %+v", r)
	}
	for _, c := range r.Checks {
		if c.Verdict != Pass {
			t.Fatalf("check %s = %s (%s)", c.Name, c.Verdict, c.Reason)
		}
	}
}

func TestEnvAssertEachFailBlocks(t *testing.T) {
	mutations := map[string]func(*Input){
		"provider_model": func(in *Input) { in.ExpectedModel = "other" },
		"insteadof":      func(in *Input) { in.ExpectedInsteadOfPrefix = "https://example.com/" },
		"env_passthrough": func(in *Input) { in.RequiredEnvFlags = []string{"BRIDGE_MISSING_FLAG"} },
		"folder_workdir": func(in *Input) { in.FolderID = 62 },
		"settings_consistent": func(in *Input) {
			in.SettingsPaths[1] = write(t, filepath.Dir(in.SettingsPaths[1]), "c.json", `{"defaultProvider":"cpa","defaultModel":"other"}`)
		},
	}
	for name, mut := range mutations {
		in := goodInput(t)
		mut(&in)
		r := Check(in)
		if r.CanDispatch {
			t.Fatalf("%s mutation still dispatchable", name)
		}
		found := false
		for _, c := range r.Checks {
			if c.Name == name && c.Verdict == Fail {
				found = true
			}
		}
		if !found {
			t.Fatalf("%s not FAIL: %+v", name, r.Checks)
		}
	}
}

func TestEnvAssertMissingIsUnknownNotPass(t *testing.T) {
	in := goodInput(t)
	in.SettingsPaths[0] = filepath.Join(t.TempDir(), "missing.json")
	r := Check(in)
	if r.CanDispatch {
		t.Fatal("missing settings must not dispatch")
	}
	for _, c := range r.Checks {
		if c.Name == "provider_model" && c.Verdict != Unknown {
			t.Fatalf("provider_model=%s want UNKNOWN", c.Verdict)
		}
	}
}
