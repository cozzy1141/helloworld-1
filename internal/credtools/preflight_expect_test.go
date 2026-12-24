package credtools

import (
	"bytes"
	"strings"
	"testing"
)

// Dispatch-side preflight: folder/workdir coordinates come from the
// dispatch payload, so Expect must be auto-constructed, never hand-typed.

func TestExpectFromDispatchAutoFolder(t *testing.T) {
	want, err := ExpectFromDispatch("/work/bridge", 0, "stickland1101/bridge")
	if err != nil {
		t.Fatalf("err=%v", err)
	}
	if want.Workdir != "/work/bridge" || want.FolderID != 74 || want.Repo != "stickland1101/bridge" {
		t.Fatalf("want=%+v", want)
	}
}

func TestExpectFromDispatchFolderMismatchBlocked(t *testing.T) {
	// Payload says folder 62 (okx) but workdir /work/bridge (74): the
	// dispatch coordinates themselves disagree, block before any grant check.
	if _, err := ExpectFromDispatch("/work/bridge", 62, ""); err == nil ||
		!strings.Contains(err.Error(), "folder_mismatch") {
		t.Fatalf("err=%v want folder_mismatch", err)
	}
	if _, err := ExpectFromDispatch("/work/unknown", 0, ""); err == nil ||
		!strings.Contains(err.Error(), "unknown_workdir") {
		t.Fatalf("err=%v want unknown_workdir", err)
	}
}

func TestPreflightGrantBindingBlocksInconsistent(t *testing.T) {
	self := selfFixture() // bridge repo grant
	v, err := PreflightGrantBinding(self, "/work/okx", 62, "stickland1101/okx")
	if err == nil || v.Consistent {
		t.Fatalf("v=%+v err=%v want blocked", v, err)
	}
	if !strings.Contains(err.Error(), "repo_mismatch") {
		t.Fatalf("err=%v want repo_mismatch surfaced", err)
	}
	v, err = PreflightGrantBinding(self, "/work/bridge", 74, "stickland1101/bridge")
	if err != nil || !v.Consistent {
		t.Fatalf("v=%+v err=%v want pass", v, err)
	}
}

func TestRunDoctorExpectFlags(t *testing.T) {
	var out, errb bytes.Buffer
	// Unknown flag value handling + auto folder from workdir: with no
	// broker env the grant-binding check must appear and fail visibly,
	// not silently skip.
	rc := RunDoctor([]string{"-no-broker", "-expect-workdir", "/work/bridge",
		"-expect-repo", "stickland1101/bridge"}, "test",
		func(string) string { return "" }, &out, &errb)
	if rc == 0 || !strings.Contains(out.String(), "grant-binding") {
		t.Fatalf("rc=%d out=%s err=%s", rc, out.String(), errb.String())
	}
	// Folder contradicting workdir is a usage error (rc=2), named.
	out.Reset()
	errb.Reset()
	rc = RunDoctor([]string{"-expect-workdir", "/work/bridge", "-expect-folder", "62"},
		"test", func(string) string { return "" }, &out, &errb)
	if rc != 2 || !strings.Contains(errb.String(), "folder_mismatch") {
		t.Fatalf("rc=%d err=%s want rc2 folder_mismatch", rc, errb.String())
	}
	// Missing value is rc=2.
	rc = RunDoctor([]string{"-expect-repo"}, "test",
		func(string) string { return "" }, &out, &errb)
	if rc != 2 {
		t.Fatalf("rc=%d want 2", rc)
	}
}

func TestExpectEnvInjection(t *testing.T) {
	env := ExpectEnv("stickland1101/bridge", "/work/bridge")
	joined := strings.Join(env, " ")
	for _, want := range []string{"BRIDGE_EXPECT_REPO=stickland1101/bridge",
		"BRIDGE_EXPECT_WORKDIR=/work/bridge", "BRIDGE_EXPECT_FOLDER_ID=74"} {
		if !strings.Contains(joined, want) {
			t.Fatalf("env=%v missing %s", env, want)
		}
	}
	// Unmapped cwd: repo only, no invented folder.
	env = ExpectEnv("stickland1101/bridge", "/home/collin/bridge")
	if len(env) != 1 || strings.Contains(strings.Join(env, " "), "FOLDER") {
		t.Fatalf("env=%v want repo only", env)
	}
	if env := ExpectEnv("", ""); len(env) != 0 {
		t.Fatalf("env=%v want empty", env)
	}
}

func TestRunDoctorExpectEnvDefault(t *testing.T) {
	env := map[string]string{
		EnvExpectRepo: "stickland1101/bridge", EnvExpectWorkdir: "/work/bridge",
		EnvExpectFolderID: "74",
	}
	var out, errb bytes.Buffer
	rc := RunDoctor([]string{"-no-broker"}, "test",
		func(k string) string { return env[k] }, &out, &errb)
	if rc == 0 || !strings.Contains(out.String(), "grant-binding") {
		t.Fatalf("rc=%d out=%s want env-injected grant-binding check", rc, out.String())
	}
	// Flag contradicting env folder via workdir override: usage error.
	out.Reset()
	errb.Reset()
	rc = RunDoctor([]string{"-expect-workdir", "/work/okx"}, "test",
		func(k string) string { return env[k] }, &out, &errb)
	if rc != 2 || !strings.Contains(errb.String(), "folder_mismatch") {
		t.Fatalf("rc=%d err=%s want rc2 folder_mismatch", rc, errb.String())
	}
}
