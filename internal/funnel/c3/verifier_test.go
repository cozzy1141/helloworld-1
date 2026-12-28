package c3

import "testing"

const (
	sha    = "89eade4cfccca40c0f40f05e067f3683bf4ac586"
	digest = "sha256:a066057a00000000000000000000000000000000000000000000000000000000"
)

func good() Input {
	return Input{HeadSHA: sha, RunConclusion: "success", ManifestStatus: 200,
		ManifestDigest: digest, DeployedDigest: digest, ImageTag: "89eade4"}
}

func TestDeliverableBareAndLegacyTag(t *testing.T) {
	if v := Verify(good()); v.State != Deliverable {
		t.Fatalf("bare tag: %v", v)
	}
	in := good()
	in.ImageTag = "sha-89eade4"
	if v := Verify(in); v.State != Deliverable {
		t.Fatalf("legacy tag: %v", v)
	}
}

func TestReportNeverMintsDeliverable(t *testing.T) {
	in := Input{ReportClaim: "done, deployed, canary PASS"}
	if v := Verify(in); v.State != Unverified {
		t.Fatalf("report-only must be unverified, got %v", v)
	}
}

func TestBlockedContradictions(t *testing.T) {
	for name, mut := range map[string]func(*Input){
		"run failure": func(i *Input) { i.RunConclusion = "failure" },
		"digest mismatch": func(i *Input) {
			i.DeployedDigest = "sha256:ba1765c100000000000000000000000000000000000000000000000000000000"
		},
	} {
		in := good()
		mut(&in)
		if v := Verify(in); v.State != Blocked {
			t.Fatalf("%s: want blocked got %v", name, v)
		}
	}
}

func TestMissingIsUnverifiedNotZero(t *testing.T) {
	in := good()
	in.ManifestStatus = 0
	in.ImageTag = "latest"
	if v := Verify(in); v.State != Unverified {
		t.Fatalf("want unverified got %v", v)
	}
	if NormalizeTag("latest") != "" {
		t.Fatal("latest must not normalize")
	}
	// v2 A1: full sha normalizes (see verifier_v2_test.go).
}
