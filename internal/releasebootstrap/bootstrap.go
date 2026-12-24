package releasebootstrap

import (
	"encoding/json"
	"fmt"
	"net/url"
	"os"
	"regexp"
	"strings"
)

// Contract constants for the public-release bootstrap claim segment.
const (
	ContractOS   = "linux"
	ContractArch = "amd64"

	EnvBootstrapSource     = "BOOTSTRAP_SOURCE"
	DefaultBootstrapSource = "tunnel"

	MaxClaimPayloadBytes = 4096
)

// ClaimBootstrap is the bootstrap segment embedded in a claim response.
// Field set is frozen by the pool §3.1 contract; do not add/remove fields.
type ClaimBootstrap struct {
	Version string `json:"version"`
	GitSHA  string `json:"git_sha"`
	URL     string `json:"url"`
	SHA256  string `json:"sha256"`
	Size    int64  `json:"size"`
	OS      string `json:"os"`
	Arch    string `json:"arch"`
}

// Claim is a minimal claim response carrying only the bootstrap segment.
type Claim struct {
	Bootstrap ClaimBootstrap `json:"bootstrap"`
}

// NewClaimBootstrap builds a segment with contract defaults for os/arch.
func NewClaimBootstrap(version, gitSHA, rawURL, sha256 string, size int64) ClaimBootstrap {
	return ClaimBootstrap{
		Version: version,
		GitSHA:  gitSHA,
		URL:     rawURL,
		SHA256:  sha256,
		Size:    size,
		OS:      ContractOS,
		Arch:    ContractArch,
	}
}

var sha256HexRe = regexp.MustCompile(`^[0-9a-f]{64}$`)
var versionRe = regexp.MustCompile(`^sha-[0-9a-f]{7,}$`)

// Validate enforces the contract invariants.
func (c ClaimBootstrap) Validate() error {
	if !versionRe.MatchString(strings.TrimSpace(c.Version)) {
		return fmt.Errorf("version must be sha-<7hex>, got %q", c.Version)
	}
	if len(strings.TrimSpace(c.GitSHA)) != 40 {
		return fmt.Errorf("git_sha must be 40 hex chars")
	}
	u, err := url.Parse(strings.TrimSpace(c.URL))
	if err != nil {
		return fmt.Errorf("url parse: %w", err)
	}
	if u.Scheme != "https" {
		return fmt.Errorf("url must be https")
	}
	if u.RawQuery != "" || u.Fragment != "" {
		return fmt.Errorf("url must not carry query/fragment")
	}
	host := strings.ToLower(u.Hostname())
	if host == "" {
		return fmt.Errorf("url host required")
	}
	// non control-plane / tunnel domains
	for _, bad := range []string{"stickland.top", "cloudflare", "tunnel", "localhost", "127.0.0.1"} {
		if strings.Contains(host, bad) {
			return fmt.Errorf("url host must not be control-plane/tunnel domain: %s", host)
		}
	}
	if !sha256HexRe.MatchString(strings.ToLower(strings.TrimSpace(c.SHA256))) {
		return fmt.Errorf("sha256 must be 64 lowercase hex")
	}
	if c.Size <= 0 {
		return fmt.Errorf("size must be >0")
	}
	if c.OS != ContractOS {
		return fmt.Errorf("os must be %s", ContractOS)
	}
	if c.Arch != ContractArch {
		return fmt.Errorf("arch must be %s", ContractArch)
	}
	return nil
}

// IsControlPlaneHost reports whether host is a control-plane/tunnel domain.
func IsControlPlaneHost(host string) bool {
	h := strings.ToLower(strings.TrimSpace(host))
	for _, bad := range []string{"stickland.top", "cloudflare", "tunnel", "localhost", "127.0.0.1"} {
		if strings.Contains(h, bad) {
			return true
		}
	}
	return false
}

// HasCredentialField checks a JSON object for forbidden credential-like keys.
func HasCredentialField(b []byte) bool {
	var m map[string]any
	if err := json.Unmarshal(b, &m); err != nil {
		// try nested
	}
	keys := []string{"token", "secret", "password", "credential", "authorization", "api_key", "apikey", "pat"}
	lower := strings.ToLower(string(b))
	for _, k := range keys {
		if strings.Contains(lower, "\""+k+"\"") {
			return true
		}
	}
	_ = m
	return false
}

// BuildClaim returns a claim response map containing only the bootstrap segment.
func BuildClaim(bs ClaimBootstrap) (Claim, error) {
	if err := bs.Validate(); err != nil {
		return Claim{}, err
	}
	return Claim{Bootstrap: bs}, nil
}

// MarshalClaim marshals a claim to JSON.
func MarshalClaim(c Claim) ([]byte, error) {
	b, err := json.Marshal(c)
	if err != nil {
		return nil, err
	}
	if len(b) > MaxClaimPayloadBytes {
		return nil, fmt.Errorf("claim payload too large: %d > %d", len(b), MaxClaimPayloadBytes)
	}
	if HasCredentialField(b) {
		return nil, fmt.Errorf("claim payload contains credential field")
	}
	return b, nil
}

// BootstrapSource returns the configured bootstrap source (default tunnel).
func BootstrapSource() string {
	v := strings.TrimSpace(os.Getenv(EnvBootstrapSource))
	if v == "" {
		v = DefaultBootstrapSource
	}
	v = strings.ToLower(v)
	if v != "release" && v != "tunnel" {
		return DefaultBootstrapSource
	}
	return v
}

// BootstrapSourceRelease reports whether release mode is selected.
func BootstrapSourceRelease() bool {
	return BootstrapSource() == "release"
}

// FlipPointer verifies candidate asset SHA by fetchSHA before flipping.
func FlipPointer(current *string, candidate ClaimBootstrap, fetchSHA func(string) (string, error)) error {
	if fetchSHA == nil {
		return fmt.Errorf("fetchSHA required")
	}
	got, err := fetchSHA(candidate.URL)
	if err != nil {
		return err
	}
	if !strings.EqualFold(strings.TrimSpace(got), strings.TrimSpace(candidate.SHA256)) {
		return fmt.Errorf("asset sha mismatch: got %s want %s", got, candidate.SHA256)
	}
	// atomicity: same tag different sha = fail (handled by caller/tag check)
	if current != nil {
		*current = candidate.Version
	}
	return nil
}

// SameTagDifferentSHA checks tag conflict.
func SameTagDifferentSHA(existingSHA, newSHA string) bool {
	return strings.TrimSpace(existingSHA) != "" && !strings.EqualFold(strings.TrimSpace(existingSHA), strings.TrimSpace(newSHA))
}
