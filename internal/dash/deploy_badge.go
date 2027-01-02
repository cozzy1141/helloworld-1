package dash

// deploy_badge.go: overview deploy badge (S6 behavior / S8
// presentation). Reads the deploy-agent's persistent state
// (BRIDGE_DEPLOY_STATE_FILE, default the deploy-agent state.json)
// plus the latest receipt (receipts/receipts.jsonl beside it) and
// renders digest short code + canary + last receipt status. Missing
// or corrupt files are the neutral empty state, never Error: no
// deploy record yet is expected, not a fault.

import (
	"bufio"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

const defaultDeployStateFile = "/home/collin/.local/state/bridge/deploy-agent/state.json"

// DeployBadge is the overview deploy status badge.
type DeployBadge struct {
	Present     bool            `json:"present"`
	Digest      string          `json:"digest,omitempty"`
	DigestShort string          `json:"digest_short,omitempty"`
	Status      string          `json:"status,omitempty"`
	Event       string          `json:"event,omitempty"`
	Canary      map[string]bool `json:"canary,omitempty"`
	UpdatedAt   string          `json:"updated_at,omitempty"`
	Text        string          `json:"text"`
}

func neutralDeployBadge() *DeployBadge {
	return &DeployBadge{Text: "deploy-badge 暂无部署记录"}
}

// deployBadgePaths resolves state + receipts paths from the configured
// path, which may point at state.json, receipts.jsonl, or the
// deploy-agent directory.
func deployBadgePaths(configured string) (statePath, receiptsPath string) {
	p := strings.TrimSpace(configured)
	if p == "" {
		p = defaultDeployStateFile
	}
	switch {
	case filepath.Base(p) == "receipts.jsonl":
		return filepath.Join(filepath.Dir(filepath.Dir(p)), "state.json"), p
	case strings.HasSuffix(p, ".json"):
		return p, filepath.Join(filepath.Dir(p), "receipts", "receipts.jsonl")
	default:
		return filepath.Join(p, "state.json"),
			filepath.Join(p, "receipts", "receipts.jsonl")
	}
}

type deployStateFile struct {
	Components map[string]struct {
		Digest    string `json:"digest"`
		UpdatedAt string `json:"updated_at"`
	} `json:"components"`
	UpdatedAt string `json:"updated_at"`
	LastEvent string `json:"last_event"`
}

type deployReceiptLine struct {
	Event  string          `json:"event"`
	Status string          `json:"status"`
	Digest string          `json:"digest"`
	Canary map[string]bool `json:"canary"`
	TS     string          `json:"ts"`
}

// lastReceiptLine reads only the tail of receipts.jsonl (it grows
// append-only) and returns the last parseable receipt.
func lastReceiptLine(path string) (deployReceiptLine, bool) {
	f, err := os.Open(path)
	if err != nil {
		return deployReceiptLine{}, false
	}
	defer f.Close()
	if info, err := f.Stat(); err == nil && info.Size() > 64<<10 {
		if _, err := f.Seek(info.Size()-(64<<10), io.SeekStart); err != nil {
			return deployReceiptLine{}, false
		}
	}
	var last deployReceiptLine
	found := false
	scanner := bufio.NewScanner(f)
	scanner.Buffer(make([]byte, 0, 64<<10), 1<<20)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		var rc deployReceiptLine
		if json.Unmarshal([]byte(line), &rc) == nil && rc.Status != "" {
			last, found = rc, true
		}
	}
	return last, found
}

// readDeployBadge builds the badge for the configured state file.
func readDeployBadge(configured string) *DeployBadge {
	statePath, receiptsPath := deployBadgePaths(configured)
	badge := neutralDeployBadge()
	if data, err := os.ReadFile(statePath); err == nil {
		var st deployStateFile
		if json.Unmarshal(data, &st) == nil {
			badge.Event = st.LastEvent
			badge.UpdatedAt = st.UpdatedAt
			// dash is the component the overview reader runs as;
			// fall back to the first component by name.
			names := make([]string, 0, len(st.Components))
			for name := range st.Components {
				names = append(names, name)
			}
			sort.Strings(names)
			for _, name := range names {
				if name == "dash" || badge.Digest == "" {
					badge.Digest = st.Components[name].Digest
				}
				if name == "dash" {
					break
				}
			}
		}
	}
	if rc, ok := lastReceiptLine(receiptsPath); ok {
		badge.Status = rc.Status
		badge.Canary = rc.Canary
		if rc.Event != "" {
			badge.Event = rc.Event
		}
		if badge.Digest == "" {
			badge.Digest = rc.Digest
		}
		if rc.TS != "" {
			badge.UpdatedAt = rc.TS
		}
	}
	if badge.Digest == "" && badge.Status == "" {
		return neutralDeployBadge()
	}
	badge.Present = true
	badge.DigestShort = badge.Digest
	if len(badge.DigestShort) > len("sha256:")+12 {
		badge.DigestShort = badge.DigestShort[:len("sha256:")+12]
	}
	parts := []string{"deploy-badge"}
	if badge.DigestShort != "" {
		parts = append(parts, badge.DigestShort)
	}
	if len(badge.Canary) > 0 {
		parts = append(parts, "canary "+deployCanaryText(badge.Canary))
	}
	if badge.Status != "" {
		parts = append(parts, "status "+badge.Status)
	}
	badge.Text = strings.Join(parts, " · ")
	return badge
}

func deployCanaryText(canary map[string]bool) string {
	var parts []string
	for _, name := range []string{"healthz", "dash", "true_row"} {
		if ok, present := canary[name]; present {
			mark := "ok"
			if !ok {
				mark = "FAIL"
			}
			parts = append(parts, name+"="+mark)
		}
	}
	extra := make([]string, 0, len(canary))
	for name := range canary {
		if name != "healthz" && name != "dash" && name != "true_row" {
			extra = append(extra, name)
		}
	}
	sort.Strings(extra)
	for _, name := range extra {
		mark := "ok"
		if !canary[name] {
			mark = "FAIL"
		}
		parts = append(parts, name+"="+mark)
	}
	return strings.Join(parts, " ")
}

// deployBadgeForConfig resolves the badge from collector config,
// falling back to BRIDGE_DEPLOY_STATE_FILE, then the default path.
func deployBadgeForConfig(configured string) *DeployBadge {
	if strings.TrimSpace(configured) == "" {
		configured = os.Getenv("BRIDGE_DEPLOY_STATE_FILE")
	}
	return readDeployBadge(configured)
}
