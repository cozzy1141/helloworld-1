package artifact

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const (
	oeEmbeddedSHA = "3a8069500dafd01fe4cdb20291a92967adbe2052f116901b206ea5a0f75f239d"
	oeOldSHA      = "1477fc8500000000000000000000000000000000000000000000000000000000"
	oeThirdSHA    = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
)

func oeManifest(piSHA string) *Manifest {
	return &Manifest{
		Version:  1,
		CacheDir: "/tmp/cache",
		Artifacts: []Spec{
			{Name: "pi-acp-pkg", URL: "https://example.invalid/pi-acp-pkg.cjs", SHA256: piSHA, Dest: "/work/pi-acp-pkg.cjs"},
			{Name: "other", URL: "https://example.invalid/other", SHA256: oeThirdSHA, Dest: "/work/other"},
		},
		Links:   []Link{{Path: "/home/collin/bridge", Target: "/work/bridge"}},
		Require: []string{"/usr/local/bin/pi"},
	}
}

// Scenario table (frozen, then_hash anchored in report):
// source==embedded + override only pi sha differs  -> ready_to_delete
// source==override(old) != embedded                 -> keep_override
// source unknown/invalid                            -> unknown (never delete)
// source is a third sha                             -> blocked_source_mismatch
// override drifts beyond pi sha                     -> blocked_override_drift
// override nil                                      -> no_override
// pi-acp-pkg missing on either side                 -> blocked_missing_artifact
func TestJudgeOverrideExitScenarios(t *testing.T) {
	embedded := oeManifest(oeEmbeddedSHA)

	drift := oeManifest(oeOldSHA)
	drift.Artifacts[1].SHA256 = oeEmbeddedSHA

	missing := oeManifest(oeOldSHA)
	missing.Artifacts = missing.Artifacts[1:]

	cases := []struct {
		name     string
		override *Manifest
		source   string
		want     OverrideExitState
	}{
		{"ready", oeManifest(oeOldSHA), oeEmbeddedSHA, OverrideReadyToDelete},
		{"redundant override already aligned", oeManifest(oeEmbeddedSHA), oeEmbeddedSHA, OverrideReadyToDelete},
		{"source still old", oeManifest(oeOldSHA), oeOldSHA, OverrideKeep},
		{"source unknown empty", oeManifest(oeOldSHA), "", OverrideUnknown},
		{"source unknown invalid", oeManifest(oeOldSHA), "not-a-sha", OverrideUnknown},
		{"source third version", oeManifest(oeOldSHA), oeThirdSHA, OverrideBlockedSourceMismatch},
		{"override drift beyond pi sha", drift, oeEmbeddedSHA, OverrideBlockedDrift},
		{"no override", nil, oeEmbeddedSHA, OverrideNone},
		{"missing artifact", missing, oeEmbeddedSHA, OverrideBlockedMissing},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			v := JudgeOverrideExit(embedded, tc.override, tc.source)
			if v.State != tc.want {
				t.Fatalf("state=%s want %s reasons=%v", v.State, tc.want, v.Reasons)
			}
			if len(v.Reasons) == 0 {
				t.Fatalf("verdict must carry machine-readable reasons")
			}
			if tc.want == OverrideReadyToDelete && !v.CanDelete {
				t.Fatalf("ready verdict must set CanDelete")
			}
			if tc.want != OverrideReadyToDelete && v.CanDelete {
				t.Fatalf("non-ready verdict must never set CanDelete")
			}
		})
	}
}

func TestRemoveOverrideIfReadyExecutesAndRollsBack(t *testing.T) {
	embedded := oeManifest(oeEmbeddedSHA)
	dir := t.TempDir()
	path := filepath.Join(dir, "artifacts.json")
	raw := []byte(`{"version":1,"cache_dir":"/tmp/cache","artifacts":[` +
		`{"name":"pi-acp-pkg","url":"https://example.invalid/pi-acp-pkg.cjs","sha256":"` + oeOldSHA + `","dest":"/work/pi-acp-pkg.cjs"},` +
		`{"name":"other","url":"https://example.invalid/other","sha256":"` + oeThirdSHA + `","dest":"/work/other"}],` +
		`"links":[{"path":"/home/collin/bridge","target":"/work/bridge"}],"require":["/usr/local/bin/pi"]}`)

	// Not ready: file untouched, ensure not called.
	if err := os.WriteFile(path, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	called := false
	v, err := RemoveOverrideIfReady(path, embedded, oeOldSHA, func() error { called = true; return nil })
	if err != nil || v.State != OverrideKeep || called {
		t.Fatalf("keep path: verdict=%+v err=%v ensureCalled=%v", v, err, called)
	}
	if _, err := os.Stat(path); err != nil {
		t.Fatalf("override must remain when not ready: %v", err)
	}

	// Ready but ensure fails: rollback restores override byte-for-byte.
	v, err = RemoveOverrideIfReady(path, embedded, oeEmbeddedSHA, func() error {
		return errors.New("ensure boom")
	})
	if err == nil || !strings.Contains(err.Error(), "ensure boom") {
		t.Fatalf("ensure failure must surface, got verdict=%+v err=%v", v, err)
	}
	got, rerr := os.ReadFile(path)
	if rerr != nil || string(got) != string(raw) {
		t.Fatalf("rollback must restore override: err=%v equal=%v", rerr, string(got) == string(raw))
	}

	// Ready and ensure passes: override gone, backup retained for audit.
	v, err = RemoveOverrideIfReady(path, embedded, oeEmbeddedSHA, func() error { return nil })
	if err != nil || v.State != OverrideReadyToDelete {
		t.Fatalf("ready path: verdict=%+v err=%v", v, err)
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("override must be removed after ensure pass, stat err=%v", err)
	}
	if v.BackupPath == "" {
		t.Fatalf("backup path must be reported")
	}
	if _, err := os.Stat(v.BackupPath); err != nil {
		t.Fatalf("backup must exist: %v", err)
	}
}
