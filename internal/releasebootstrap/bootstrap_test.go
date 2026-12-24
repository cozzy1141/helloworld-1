package releasebootstrap

import (
	"encoding/json"
	"os"
	"testing"
)

func TestClaimBootstrapValidate(t *testing.T) {
	bs := NewClaimBootstrap("sha-abcdef1", "0123456789abcdef0123456789abcdef01234567",
		"https://github.com/stickland1101/bridge-release/releases/download/sha-abcdef1/bridge-linux-amd64",
		"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef", 18342048)
	if err := bs.Validate(); err != nil {
		t.Fatal(err)
	}
	c, err := BuildClaim(bs)
	if err != nil {
		t.Fatal(err)
	}
	b, err := MarshalClaim(c)
	if err != nil {
		t.Fatal(err)
	}
	if len(b) >= MaxClaimPayloadBytes {
		t.Fatalf("payload too large: %d", len(b))
	}
	var m map[string]any
	if err := json.Unmarshal(b, &m); err != nil {
		t.Fatal(err)
	}
	bsm, ok := m["bootstrap"].(map[string]any)
	if !ok {
		t.Fatal("missing bootstrap segment")
	}
	for _, k := range []string{"version", "git_sha", "url", "sha256", "size", "os", "arch"} {
		if _, ok := bsm[k]; !ok {
			t.Fatalf("missing field %s", k)
		}
	}
	if len(bsm) != 7 {
		t.Fatalf("unexpected field count: %d", len(bsm))
	}
	if HasCredentialField(b) {
		t.Fatal("credential field present")
	}
}

func TestClaimBootstrapRejectsBadURL(t *testing.T) {
	bs := NewClaimBootstrap("sha-abcdef1", "0123456789abcdef0123456789abcdef01234567",
		"https://control.example.com/bootstrap?token=secret",
		"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef", 10)
	if err := bs.Validate(); err == nil {
		t.Fatal("expected error")
	}
}

func TestBootstrapSourceDefaultTunnel(t *testing.T) {
	os.Unsetenv(EnvBootstrapSource)
	if BootstrapSource() != "tunnel" {
		t.Fatalf("got %s", BootstrapSource())
	}
	if BootstrapSourceRelease() {
		t.Fatal("expected false")
	}
}

func TestFlipPointerRejectsMismatch(t *testing.T) {
	bs := NewClaimBootstrap("sha-abcdef1", "0123456789abcdef0123456789abcdef01234567",
		"https://github.com/stickland1101/bridge-release/releases/download/sha-abcdef1/bridge-linux-amd64",
		"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef", 10)
	err := FlipPointer(nil, bs, func(string) (string, error) {
		return "deadbeef", nil
	})
	if err == nil {
		t.Fatal("expected mismatch error")
	}
}

func TestSameTagDifferentSHA(t *testing.T) {
	if !SameTagDifferentSHA("aaa", "bbb") {
		t.Fatal("expected true")
	}
	if SameTagDifferentSHA("aaa", "aaa") {
		t.Fatal("expected false")
	}
}

func TestSmokeClaimBootstrap(t *testing.T) {
	bs := NewClaimBootstrap("sha-abcdef1", "0123456789abcdef0123456789abcdef01234567",
		"https://github.com/stickland1101/bridge-release/releases/download/sha-abcdef1/bridge-linux-amd64",
		"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef", 18342048)
	c, err := BuildClaim(bs)
	if err != nil {
		t.Fatal(err)
	}
	b, err := MarshalClaim(c)
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("CLAIM_BOOTSTRAP_PAYLOAD=%s", string(b))
}
