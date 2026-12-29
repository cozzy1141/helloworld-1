// Package relaygate is the binary G0-G6 acceptance gate for the Windows
// (unicom) relay executor artifact. It only judges evidence; it never
// installs, registers, starts, or enables anything. Enabling stays off by
// default and requires an explicit user authorization on top of all gates
// passing (unicom remains disabled and out of supply until then).
package relaygate

import (
	"encoding/json"
	"fmt"
	"io"
	"strings"
)

// Evidence is the machine-readable proof collected for one Windows artifact.
// Every field defaults to the failing value, so missing evidence fails closed.
type Evidence struct {
	ArtifactName         string `json:"artifact_name"`
	ArtifactSizeBytes    int64  `json:"artifact_size_bytes"`
	ExpectedSHA256       string `json:"expected_sha256"`
	ActualSHA256         string `json:"actual_sha256"`
	ExpectedVersion      string `json:"expected_version"`
	ReportedVersion      string `json:"reported_version"`
	InstallDryRunOK      bool   `json:"install_dry_run_ok"`
	InstallDryRunNoWrite bool   `json:"install_dry_run_no_write"`
	ServiceRegistered    bool   `json:"service_registered"`
	ServiceName          string `json:"service_name"`
	HealthOK             bool   `json:"health_ok"`
	HealthStatus         string `json:"health_status"`
	RollbackReady        bool   `json:"rollback_ready"`
	RollbackArtifact     string `json:"rollback_artifact"`
	// UserAuthorizedEnable is the explicit user order to enable. It is never
	// inferred from gate results.
	UserAuthorizedEnable bool `json:"user_authorized_enable"`
}

// Gate is one binary verdict.
type Gate struct {
	ID     string `json:"id"`
	Name   string `json:"name"`
	Pass   bool   `json:"pass"`
	Detail string `json:"detail"`
}

// Report is the full verdict. Enabled is always false: this package judges,
// the enable action itself belongs to a separately authorized step.
type Report struct {
	Gates         []Gate `json:"gates"`
	AllPass       bool   `json:"all_pass"`
	EnableAllowed bool   `json:"enable_allowed"`
	Enabled       bool   `json:"enabled"`
}

func isSHA256(s string) bool {
	if len(s) != 64 {
		return false
	}
	for _, c := range s {
		if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f' || c >= 'A' && c <= 'F') {
			return false
		}
	}
	return true
}

// Evaluate judges G0-G6:
// G0 exe artifact present, G1 sha256 match, G2 version readback,
// G3 install dry-run without writes, G4 service registration,
// G5 health probe, G6 rollback ready.
func Evaluate(ev Evidence) Report {
	health := strings.ToLower(strings.TrimSpace(ev.HealthStatus))
	gates := []Gate{
		{ID: "G0", Name: "exe-artifact", Pass: ev.ArtifactSizeBytes > 0 &&
			strings.HasSuffix(strings.ToLower(strings.TrimSpace(ev.ArtifactName)), ".exe"),
			Detail: fmt.Sprintf("name=%q size=%d", ev.ArtifactName, ev.ArtifactSizeBytes)},
		{ID: "G1", Name: "sha256", Pass: isSHA256(ev.ExpectedSHA256) &&
			isSHA256(ev.ActualSHA256) &&
			strings.EqualFold(ev.ExpectedSHA256, ev.ActualSHA256),
			Detail: "expected/actual sha256 must be 64-hex and equal"},
		{ID: "G2", Name: "version-readback", Pass: strings.TrimSpace(ev.ExpectedVersion) != "" &&
			strings.TrimSpace(ev.ExpectedVersion) == strings.TrimSpace(ev.ReportedVersion),
			Detail: fmt.Sprintf("expected=%q reported=%q", ev.ExpectedVersion, ev.ReportedVersion)},
		{ID: "G3", Name: "install-dry-run", Pass: ev.InstallDryRunOK && ev.InstallDryRunNoWrite,
			Detail: fmt.Sprintf("dry_run_ok=%v no_write=%v", ev.InstallDryRunOK, ev.InstallDryRunNoWrite)},
		{ID: "G4", Name: "service-registration", Pass: ev.ServiceRegistered &&
			strings.TrimSpace(ev.ServiceName) != "",
			Detail: fmt.Sprintf("registered=%v name=%q", ev.ServiceRegistered, ev.ServiceName)},
		{ID: "G5", Name: "health-probe", Pass: ev.HealthOK && (health == "ok" || health == "healthy"),
			Detail: fmt.Sprintf("health_ok=%v status=%q", ev.HealthOK, ev.HealthStatus)},
		{ID: "G6", Name: "rollback", Pass: ev.RollbackReady &&
			strings.TrimSpace(ev.RollbackArtifact) != "",
			Detail: fmt.Sprintf("ready=%v artifact=%q", ev.RollbackReady, ev.RollbackArtifact)},
	}
	all := true
	for _, g := range gates {
		all = all && g.Pass
	}
	return Report{
		Gates:         gates,
		AllPass:       all,
		EnableAllowed: all && ev.UserAuthorizedEnable,
		Enabled:       false,
	}
}

// DecodeEvidence strictly decodes one evidence JSON document.
func DecodeEvidence(r io.Reader) (Evidence, error) {
	dec := json.NewDecoder(r)
	dec.DisallowUnknownFields()
	var ev Evidence
	if err := dec.Decode(&ev); err != nil {
		return Evidence{}, err
	}
	if dec.More() {
		return Evidence{}, fmt.Errorf("trailing data after evidence JSON")
	}
	return ev, nil
}
