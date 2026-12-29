// Package prodshadow verifies a production local shadow clone: the shadow
// must run the exact same image digest as production, read a read-only DB
// snapshot (never the live prod DB), answer healthz with JSON ok=true, and
// sit on the single-writer host so it can never become a second writer.
package prodshadow

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// Plan describes one prod->shadow clone to verify. All fields are required;
// ValidateAt fails closed on any missing or inconsistent value.
type Plan struct {
	ProdDigest             string
	ShadowDigest           string
	ProdDBPath             string
	SnapshotPath           string
	ExpectedSnapshotSHA256 string
	SnapshotSource         string
	SnapshotTakenAt        time.Time
	HealthzURL             string
	WriterHost             string // the single writer (prod host)
	ShadowHost             string // must equal WriterHost: local clone only
	ReadOnly               bool   // shadow DB mount/open must be read-only
}

// Report is the machine-readable verdict of Check.
type Report struct {
	OK             bool     `json:"ok"`
	Problems       []string `json:"problems,omitempty"`
	SnapshotSHA256 string   `json:"snapshot_sha256,omitempty"`
}

// isLowerHex64 reports whether s is exactly 64 lowercase hex chars, the
// shared shape of a sha256 digest body and a snapshot checksum.
func isLowerHex64(s string) bool {
	if len(s) != 64 {
		return false
	}
	for _, c := range s {
		if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f') {
			return false
		}
	}
	return true
}

func validDigest(d string) bool {
	hexPart, ok := strings.CutPrefix(d, "sha256:")
	return ok && isLowerHex64(hexPart)
}

func validSHA256Hex(s string) bool { return isLowerHex64(s) }

// problems accumulates fail-closed findings so callers see every defect in
// one pass instead of fix-one-rerun cycles.
type problems []string

func (ps *problems) add(msg string) { *ps = append(*ps, msg) }

func (ps *problems) addf(format string, args ...any) {
	*ps = append(*ps, fmt.Sprintf(format, args...))
}

func (ps problems) err(prefix string) error {
	if len(ps) == 0 {
		return nil
	}
	return fmt.Errorf("%s: %s", prefix, strings.Join(ps, "; "))
}

// ValidateAt checks the static invariants of the plan at time now.
func (p Plan) ValidateAt(now time.Time) error {
	var bad problems
	if !validDigest(p.ProdDigest) || !validDigest(p.ShadowDigest) {
		bad.add("prod/shadow digest must be sha256:<64 lowercase hex>")
	} else if p.ProdDigest != p.ShadowDigest {
		bad.addf("digest mismatch: prod %s != shadow %s", p.ProdDigest, p.ShadowDigest)
	}
	if strings.TrimSpace(p.ProdDBPath) == "" {
		bad.add("prod DB path empty")
	}
	if strings.TrimSpace(p.SnapshotPath) == "" {
		bad.add("snapshot path empty")
	} else if filepath.Clean(p.SnapshotPath) == filepath.Clean(p.ProdDBPath) {
		bad.add("snapshot path equals prod DB path (shadow must not open the live DB)")
	}
	if !validSHA256Hex(p.ExpectedSnapshotSHA256) {
		bad.add("expected snapshot sha256 must be 64 lowercase hex")
	}
	if strings.TrimSpace(p.SnapshotSource) == "" {
		bad.add("snapshot source empty (record host/db/method)")
	}
	if p.SnapshotTakenAt.IsZero() {
		bad.add("snapshot taken-at zero (record when the snapshot was taken)")
	} else if p.SnapshotTakenAt.After(now) {
		bad.add("snapshot taken-at is in the future")
	}
	if u, err := url.Parse(p.HealthzURL); err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		bad.add("healthz url must be http(s)://host/.../healthz")
	} else if strings.TrimSuffix(u.Path, "/") != "/healthz" && !strings.HasSuffix(strings.TrimSuffix(u.Path, "/"), "/healthz") {
		bad.add("healthz url path must end in /healthz")
	}
	if strings.TrimSpace(p.WriterHost) == "" {
		bad.add("writer host empty (name the single writer)")
	} else if p.ShadowHost != p.WriterHost {
		bad.addf("shadow host %q != single-writer host %q (local clone only, no second writer)", p.ShadowHost, p.WriterHost)
	}
	if !p.ReadOnly {
		bad.add("shadow is not read-only (ReadOnly must be true)")
	}
	return bad.err("prod shadow plan invalid")
}

// VerifySnapshot hashes the snapshot file and requires it to be a regular,
// non-writable file whose sha256 matches the plan.
func VerifySnapshot(p Plan) (string, error) {
	info, err := os.Stat(p.SnapshotPath)
	if err != nil {
		return "", fmt.Errorf("snapshot stat: %w", err)
	}
	if !info.Mode().IsRegular() {
		return "", fmt.Errorf("snapshot %s is not a regular file", p.SnapshotPath)
	}
	if info.Mode().Perm()&0o222 != 0 {
		return "", fmt.Errorf("snapshot %s is writable (mode %04o); chmod 400 before mounting read-only", p.SnapshotPath, info.Mode().Perm())
	}
	f, err := os.Open(p.SnapshotPath)
	if err != nil {
		return "", fmt.Errorf("snapshot open: %w", err)
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", fmt.Errorf("snapshot read: %w", err)
	}
	actual := hex.EncodeToString(h.Sum(nil))
	if actual != p.ExpectedSnapshotSHA256 {
		return actual, fmt.Errorf("snapshot sha256 mismatch: actual %s != expected %s", actual, p.ExpectedSnapshotSHA256)
	}
	return actual, nil
}

// ProbeHealthz requires HTTP 200 with a JSON body {"ok":true}; an SPA HTML
// 200 or ok=false is a failure, not liveness.
func ProbeHealthz(ctx context.Context, client *http.Client, healthzURL string) error {
	if client == nil {
		client = &http.Client{Timeout: 10 * time.Second}
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, healthzURL, nil)
	if err != nil {
		return fmt.Errorf("healthz request: %w", err)
	}
	resp, err := client.Do(req)
	if err != nil {
		return fmt.Errorf("healthz probe: %w", err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
	if err != nil {
		return fmt.Errorf("healthz read: %w", err)
	}
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("healthz status %d, want 200", resp.StatusCode)
	}
	var decoded struct {
		OK *bool `json:"ok"`
	}
	if err := json.Unmarshal(body, &decoded); err != nil {
		return fmt.Errorf("healthz body is not JSON ok object: %v", err)
	}
	if decoded.OK == nil || !*decoded.OK {
		return fmt.Errorf("healthz ok != true: %s", strings.TrimSpace(string(body)))
	}
	return nil
}

// Check runs plan validation, snapshot verification and the healthz probe,
// accumulating every problem instead of stopping at the first.
func Check(ctx context.Context, p Plan, client *http.Client, now time.Time) Report {
	rep := Report{OK: true}
	if err := p.ValidateAt(now); err != nil {
		rep.Problems = append(rep.Problems, err.Error())
	}
	if sum, err := VerifySnapshot(p); err != nil {
		rep.Problems = append(rep.Problems, err.Error())
		rep.SnapshotSHA256 = sum
	} else {
		rep.SnapshotSHA256 = sum
	}
	if err := ProbeHealthz(ctx, client, p.HealthzURL); err != nil {
		rep.Problems = append(rep.Problems, err.Error())
	}
	rep.OK = len(rep.Problems) == 0
	return rep
}
