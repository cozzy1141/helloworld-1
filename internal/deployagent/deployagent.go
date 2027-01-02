// Package deployagent is the pull-type deploy agent for pipeline scheme C
// (pipeline-deploy-agent, 2027-01-02): it polls deploy claim tickets,
// pulls the ticket image by digest pin, swaps containers keeping the old
// one as <name>-bak, runs canary checks (healthz / dash page / true-row
// persistent surface) and writes a persistent receipt
// (pipeline_deploy_ok / pipeline_rollback). On any canary failure it
// rolls back to the bak container automatically.
//
// Claim tickets align with keeper-state/pipeline.py build_claim_ticket
// (trunk/sha/image/digest/previous_digest/components/
// unsupported_components/dash_env_file/canary_checks, no secrets).
// broker /v1/data is not wired yet: FileClaimSource reads a local claim
// directory, BrokerClaimSource is an explicit not-wired stub that never
// fakes success.
package deployagent

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/stickland1101/bridge/internal/pipelinedeploy"
)

const (
	EventDeployOK = "pipeline_deploy_ok"
	EventRollback = "pipeline_rollback"
)

var digestRe = regexp.MustCompile(`^sha256:[0-9a-f]{64}$`)

// ValidateDigest accepts only sha256:<64 lowercase hex>; tags such as
// latest are rejected so a claim can never deploy a moving target.
func ValidateDigest(d string) error {
	if !digestRe.MatchString(d) {
		return fmt.Errorf("digest %q is not sha256:<64hex> (tag/latest rejected)", d)
	}
	return nil
}

// ComponentSpec overrides how one component maps to a container.
// Empty fields fall back to the registry / ticket values.
type ComponentSpec struct {
	Container string `json:"container,omitempty"`
	Image     string `json:"image,omitempty"`
	// Digest is this component's own image digest pin. Components
	// never borrow another component's digest: dash and relay are
	// different images, so relay@<dash digest> is manifest unknown
	// (true-row receipt deploy-10970bb-wire-20270102). The ticket
	// top-level digest is only the dash default (or a sole
	// component's, for legacy single-component tickets).
	Digest string `json:"digest,omitempty"`
	// PreviousDigest is this component's pre-deploy digest.
	PreviousDigest string `json:"previous_digest,omitempty"`
	// ResolveDigest asks the agent to resolve Digest by pulling
	// Image:tag and reading RepoDigests when Digest is missing.
	// A valid Digest pin always wins over resolution.
	ResolveDigest bool     `json:"resolve_digest,omitempty"`
	RunArgs       []string `json:"run_args,omitempty"`
	Command       []string `json:"command,omitempty"`
}

// ComponentDetail is the per-component deploy record in a receipt:
// each component's own image/digest/previous_digest, so keeper
// never has to guess which digest belongs to which component.
type ComponentDetail struct {
	Image          string `json:"image,omitempty"`
	Digest         string `json:"digest,omitempty"`
	PreviousDigest string `json:"previous_digest,omitempty"`
	Container      string `json:"container,omitempty"`
}

// ClaimTicket is one deploy claim (pipeline.py build_claim_ticket shape,
// plus optional component_specs for scratch/canary containers).
type ClaimTicket struct {
	Kind                  string                   `json:"kind"`
	TicketID              string                   `json:"ticket_id"`
	Channel               string                   `json:"channel,omitempty"`
	RowID                 string                   `json:"row_id,omitempty"`
	Trunk                 string                   `json:"trunk,omitempty"`
	Repo                  string                   `json:"repo,omitempty"`
	Branch                string                   `json:"branch,omitempty"`
	SHA                   string                   `json:"sha,omitempty"`
	Image                 string                   `json:"image"`
	Digest                string                   `json:"digest"`
	PreviousDigest        string                   `json:"previous_digest,omitempty"`
	Components            []string                 `json:"components"`
	UnsupportedComponents []string                 `json:"unsupported_components,omitempty"`
	DashEnvFile           string                   `json:"dash_env_file,omitempty"`
	AccountNodeEnvFile    string                   `json:"account_node_env_file,omitempty"`
	CanaryChecks          []string                 `json:"canary_checks,omitempty"`
	Rollback              string                   `json:"rollback,omitempty"`
	ComponentSpecs        map[string]ComponentSpec `json:"component_specs,omitempty"`

	sourcePath string // file claim origin, for Ack rename
}

// Receipt is the persistent deploy verdict written per claim.
type Receipt struct {
	Event          string   `json:"event"`
	Status         string   `json:"status"` // deployed|noop|rolled_back|unsupported|rejected|failed
	TicketID       string   `json:"ticket_id"`
	RowID          string   `json:"row_id,omitempty"`
	Trunk          string   `json:"trunk,omitempty"`
	SHA            string   `json:"sha,omitempty"`
	Image          string   `json:"image,omitempty"`
	Digest         string   `json:"digest,omitempty"`
	PreviousDigest string   `json:"previous_digest,omitempty"`
	Components     []string `json:"components,omitempty"`
	// ComponentsDetail carries every component's own digest;
	// top-level Digest/PreviousDigest above stay the dash
	// component's for keeper parsers that read only the top level.
	ComponentsDetail      map[string]ComponentDetail `json:"components_detail,omitempty"`
	ComponentDigests      map[string]string          `json:"component_digests,omitempty"`
	UnsupportedComponents []string                   `json:"unsupported_components,omitempty"`
	Canary                map[string]bool            `json:"canary,omitempty"`
	Decision              string                     `json:"decision,omitempty"`
	GateEventIDs          []string                   `json:"gate_event_ids,omitempty"`
	Noop                  bool                       `json:"noop,omitempty"`
	Reason                string                     `json:"reason,omitempty"`
	TS                    string                     `json:"ts"`
}

// ComponentState records the digest currently deployed for a component.
type ComponentState struct {
	Digest    string `json:"digest"`
	Container string `json:"container,omitempty"`
	UpdatedAt string `json:"updated_at,omitempty"`
}

// State is the agent-local deployed-digest record (noop judgement).
type State struct {
	Components   map[string]ComponentState `json:"components"`
	UpdatedAt    string                    `json:"updated_at,omitempty"`
	LastEvent    string                    `json:"last_event,omitempty"`
	LastTicketID string                    `json:"last_ticket_id,omitempty"`
}

// Runner executes external commands (docker); injected for tests.
type Runner interface {
	Run(ctx context.Context, name string, args ...string) (string, error)
}

// ExecRunner is the production Runner backed by exec.Command.
type ExecRunner struct{}

func (ExecRunner) Run(ctx context.Context, name string, args ...string) (string, error) {
	out, err := exec.CommandContext(ctx, name, args...).CombinedOutput()
	if err != nil {
		return string(out), fmt.Errorf("%s %s: %w: %s",
			name, redactArgs(args), err, strings.TrimSpace(string(out)))
	}
	return string(out), nil
}

// Fetcher reads a canary URL; injected for tests.
type Fetcher func(ctx context.Context, url string) (status int, body string, err error)

// HTTPFetcher is the production Fetcher.
func HTTPFetcher(ctx context.Context, url string) (int, string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return 0, "", err
	}
	client := &http.Client{Timeout: 5 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return 0, "", err
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	return resp.StatusCode, string(data), err
}

// ClaimSource supplies claim tickets and acknowledges consumed ones.
type ClaimSource interface {
	Claims(ctx context.Context) ([]ClaimTicket, error)
	Ack(ctx context.Context, t ClaimTicket) error
}

// FileClaimSource reads *.json claim tickets from a local directory.
// Ack renames the claim file to <name>.done (kept as evidence).
// A missing directory is the neutral no-claim state, not an error.
type FileClaimSource struct{ Dir string }

func (s *FileClaimSource) Claims(context.Context) ([]ClaimTicket, error) {
	entries, err := os.ReadDir(s.Dir)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var names []string
	for _, e := range entries {
		if !e.IsDir() && strings.HasSuffix(e.Name(), ".json") {
			names = append(names, e.Name())
		}
	}
	sort.Strings(names)
	var claims []ClaimTicket
	for _, name := range names {
		path := filepath.Join(s.Dir, name)
		data, err := os.ReadFile(path)
		if err != nil {
			return nil, fmt.Errorf("claim %s: %w", name, err)
		}
		var t ClaimTicket
		if err := json.Unmarshal(data, &t); err != nil {
			return nil, fmt.Errorf("claim %s: %w", name, err)
		}
		t.sourcePath = path
		claims = append(claims, t)
	}
	return claims, nil
}

func (s *FileClaimSource) Ack(_ context.Context, t ClaimTicket) error {
	if t.sourcePath == "" {
		return nil
	}
	return os.Rename(t.sourcePath, t.sourcePath+".done")
}

// ErrBrokerNotWired marks the broker /v1/data claim channel as not yet
// connected; it must surface as an explicit error, never fake success.
var ErrBrokerNotWired = errors.New("broker /v1/data claim source not wired")

// BrokerClaimSource is the reserved broker /v1/data source (stub).
type BrokerClaimSource struct{ Endpoint string }

func (s *BrokerClaimSource) Claims(context.Context) ([]ClaimTicket, error) {
	return nil, ErrBrokerNotWired
}

func (s *BrokerClaimSource) Ack(context.Context, ClaimTicket) error {
	return ErrBrokerNotWired
}

// DefaultRegistry maps supported components to containers. mcp has no
// deploy path (pipeline.py UNSUPPORTED_COMPONENTS) and unknown
// components are likewise unsupported, never default-deployable.
func DefaultRegistry() map[string]ComponentSpec {
	return map[string]ComponentSpec{
		"dash":    {Container: "bridge-dash"},
		"relay":   {Container: "bridge-relay"},
		"control": {Container: "bridge-cred-broker"},
	}
}

// Agent consumes claim tickets and deploys them.
type Agent struct {
	Source     ClaimSource
	Runner     Runner
	Registry   map[string]ComponentSpec
	ReceiptDir string
	StatePath  string
	// GateEventsPath is the append-only gate_events.jsonl surface;
	// empty defaults next to receipts. ExpectedTrunk, when set,
	// rejects tickets for another trunk (dual-trunk isolation).
	GateEventsPath string
	ExpectedTrunk  string
	Disabled       bool
	DisableFile    string
	HealthzURL     string
	DashURL        string
	DashNeedle     string
	Fetch          Fetcher

	CanaryAttempts int
	CanaryInterval time.Duration
	Sleep          func(time.Duration)
	Now            func() time.Time
	Logf           func(format string, args ...any)
}

func (a *Agent) logf(format string, args ...any) {
	if a.Logf != nil {
		a.Logf(format, args...)
	}
}

func (a *Agent) now() time.Time {
	if a.Now != nil {
		return a.Now()
	}
	return time.Now()
}

func (a *Agent) disabled() bool {
	if a.Disabled {
		return true
	}
	if a.DisableFile != "" {
		if _, err := os.Stat(a.DisableFile); err == nil {
			return true
		}
	}
	return false
}

// RunOnce polls the claim source once and processes every claim.
// Disabled: claims are not consumed, only queued in the log (S7).
// No claim: neutral idle log, no Error (S8).
func (a *Agent) RunOnce(ctx context.Context) ([]Receipt, error) {
	if a.disabled() {
		a.logf("deploy-agent: disabled, claim 排队等待恢复 (keeper SSH 兜底一周期)")
		return nil, nil
	}
	claims, err := a.Source.Claims(ctx)
	if err != nil {
		return nil, err
	}
	if len(claims) == 0 {
		a.logf("deploy-agent: no claim (idle)")
		return nil, nil
	}
	var receipts []Receipt
	for _, t := range claims {
		rc := a.process(ctx, t)
		receipts = append(receipts, rc)
		if err := a.Source.Ack(ctx, t); err != nil {
			a.logf("deploy-agent: ack %s failed: %v", t.TicketID, err)
		}
		if chainStops(rc) {
			// Failure segment stops the chain (S3): later claims
			// stay queued unacked for the next poll, never deploy
			// on top of a rolled-back/failed segment.
			a.logf("deploy-agent: pipeline segment %s, chain stopped, %d claim(s) queued",
				rc.Status, len(claims)-len(receipts))
			break
		}
	}
	return receipts, nil
}

func (a *Agent) registry() map[string]ComponentSpec {
	if a.Registry != nil {
		return a.Registry
	}
	return DefaultRegistry()
}

func (a *Agent) specFor(t ClaimTicket, comp string) ComponentSpec {
	spec := a.registry()[comp]
	if override, ok := t.ComponentSpecs[comp]; ok {
		if override.Container != "" {
			spec.Container = override.Container
		}
		if override.Image != "" {
			spec.Image = override.Image
		}
		if override.RunArgs != nil {
			spec.RunArgs = override.RunArgs
		}
		if override.Command != nil {
			spec.Command = override.Command
		}
		if override.Digest != "" {
			spec.Digest = override.Digest
		}
		if override.PreviousDigest != "" {
			spec.PreviousDigest = override.PreviousDigest
		}
		if override.ResolveDigest {
			spec.ResolveDigest = true
		}
	}
	if spec.Image == "" {
		spec.Image = t.Image
	}
	return spec
}

// partition splits ticket components into deployable ones and explicit
// unsupported ones (mcp/unknown, merged with ticket-declared list).
func (a *Agent) partition(t ClaimTicket) (supported, unsupported []string) {
	unsupported = append([]string{}, t.UnsupportedComponents...)
	for _, comp := range t.Components {
		if _, ok := a.registry()[comp]; ok {
			supported = append(supported, comp)
		} else if !contains(unsupported, comp) {
			unsupported = append(unsupported, comp)
		}
	}
	return supported, unsupported
}

func (a *Agent) loadState() State {
	st := State{Components: map[string]ComponentState{}}
	data, err := os.ReadFile(a.StatePath)
	if err == nil {
		_ = json.Unmarshal(data, &st)
		if st.Components == nil {
			st.Components = map[string]ComponentState{}
		}
	}
	return st
}

func (a *Agent) saveState(st State) error {
	st.UpdatedAt = a.now().UTC().Format(time.RFC3339)
	if err := os.MkdirAll(filepath.Dir(a.StatePath), 0o755); err != nil {
		return err
	}
	data, err := json.MarshalIndent(st, "", "  ")
	if err != nil {
		return err
	}
	tmp := a.StatePath + ".tmp"
	if err := os.WriteFile(tmp, append(data, '\n'), 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, a.StatePath)
}

// writeReceipt persists the receipt (file + receipts.jsonl append) so
// the true-row keyword lands on a persistent surface, not stdout.
func (a *Agent) writeReceipt(rc Receipt) {
	if err := os.MkdirAll(a.ReceiptDir, 0o755); err != nil {
		a.logf("deploy-agent: receipt dir: %v", err)
		return
	}
	data, err := json.MarshalIndent(rc, "", "  ")
	if err != nil {
		return
	}
	name := "receipt-" + rc.TicketID + ".json"
	if rc.TicketID == "" {
		name = "receipt-" + a.now().UTC().Format("20060102T150405") + ".json"
	}
	if err := os.WriteFile(filepath.Join(a.ReceiptDir, name),
		append(data, '\n'), 0o644); err != nil {
		a.logf("deploy-agent: write receipt: %v", err)
	}
	line, _ := json.Marshal(rc)
	f, err := os.OpenFile(filepath.Join(a.ReceiptDir, "receipts.jsonl"),
		os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		a.logf("deploy-agent: receipts.jsonl: %v", err)
		return
	}
	defer f.Close()
	_, _ = f.Write(append(line, '\n'))
}

func (a *Agent) finish(rc Receipt) Receipt {
	rc.TS = a.now().UTC().Format(time.RFC3339)
	a.writeReceipt(rc)
	a.logf("%s", StatusLine(rc))
	return rc
}

type deployedComp struct {
	comp string
	spec ComponentSpec
	had  bool // an old container was renamed to <name>-bak
}

// chainStops reports whether a receipt ends this poll's chain:
// rolled back, failed, noop canary failure or unknown decision.
func chainStops(rc Receipt) bool {
	switch rc.Status {
	case "rolled_back", "failed", "noop_canary_failed", "deployed_unknown":
		return true
	}
	return false
}

// finishWithEvents appends pipeline_stage events to gate_events
// before writing the receipt, so the receipt carries their ids.
// A gate write failure is named in the receipt, never faked away.
func (a *Agent) finishWithEvents(rc Receipt, t ClaimTicket,
	events []pipelinedeploy.StageEvent) Receipt {
	ids, err := a.appendGateEvents(t, events)
	rc.GateEventIDs = ids
	if err != nil {
		a.logf("deploy-agent: gate_events: %v", err)
		if rc.Reason != "" {
			rc.Reason += "; "
		}
		rc.Reason += "gate_events: " + err.Error()
	}
	return a.finish(rc)
}

// decideTicket maps this agent's ticket+canary map onto the pure
// pipelinedeploy.Decide core (single decision truth, pipeline B).
// preDigest is the digest running before this ticket; canaryDigest
// is the digest running when canary ran. Unrequested checks do not
// fail the decision, but any failed check (incl. unknown names)
// forces rollback through the true_row leg.
func decideTicket(t ClaimTicket, preDigest, canaryDigest string,
	canary map[string]bool) pipelinedeploy.Decision {
	requested := map[string]bool{}
	for _, c := range t.CanaryChecks {
		requested[c] = true
	}
	leg := func(name string) bool {
		if len(requested) > 0 && !requested[name] {
			return true
		}
		return canary[name]
	}
	return pipelinedeploy.Decide(pipelinedeploy.ClaimTicket{
		RowID: t.RowID, Trunk: t.Trunk, SHA: t.SHA, Image: t.Image,
		Digest: t.Digest, PreviousDigest: t.PreviousDigest,
		Components: t.Components, DashEnvFile: t.DashEnvFile,
		CanaryChecks: t.CanaryChecks,
	}, preDigest, pipelinedeploy.Canary{
		Healthz: leg("healthz"), Dash: leg("dash"),
		TrueRow: leg("true_row") && allTrue(canary),
		Digest:  canaryDigest,
	})
}

// primaryComponent is the component the ticket top level mirrors:
// dash when present, else the first supported component.
func primaryComponent(supported []string) string {
	for _, comp := range supported {
		if comp == "dash" {
			return comp
		}
	}
	if len(supported) > 0 {
		return supported[0]
	}
	return ""
}

// resolveComponents gives every supported component its own digest:
// a valid spec.digest pin wins; a missing digest resolves by
// pulling spec.image:tag and reading RepoDigests; the ticket
// top-level digest is only the dash default (sole component:
// legacy default). A non-dash component in a multi-component
// ticket never borrows the top-level (dash) digest. Resolution
// for all components happens before any container swap, so a
// rejected ticket has zero run side effects.
func (a *Agent) resolveComponents(ctx context.Context, t ClaimTicket,
	supported []string) (map[string]ComponentSpec, error) {
	specs := map[string]ComponentSpec{}
	for _, comp := range supported {
		spec := a.specFor(t, comp)
		// Top-level digest may default a component only when it
		// is dash, the sole component, or it deploys the very
		// same image as the ticket (legacy no-specs ticket where
		// dash+relay share one image). A component with its own
		// different image must carry/resolve its own digest.
		topDefault := comp == "dash" || len(supported) == 1 ||
			imageRepo(spec.Image) == imageRepo(t.Image)
		if spec.PreviousDigest == "" && topDefault {
			spec.PreviousDigest = t.PreviousDigest
		}
		if spec.PreviousDigest != "" {
			if err := ValidateDigest(spec.PreviousDigest); err != nil {
				return specs, fmt.Errorf("component %s previous_digest: %w", comp, err)
			}
		}
		switch {
		case spec.Digest != "":
			if err := ValidateDigest(spec.Digest); err != nil {
				return specs, fmt.Errorf("component %s digest: %w", comp, err)
			}
		default:
			if _, _, tagged := imageTag(spec.Image); tagged {
				resolved, err := a.resolveImageTagDigest(ctx, spec.Image)
				if err != nil {
					return specs, fmt.Errorf("component %s: %w", comp, err)
				}
				spec.Digest = resolved
			} else if topDefault && ValidateDigest(t.Digest) == nil {
				spec.Digest = t.Digest
			} else {
				return specs, fmt.Errorf(
					"component %s: missing digest and image %q has no tag to resolve "+
						"(top-level digest never borrowed across images)",
					comp, spec.Image)
			}
		}
		spec.Image = imageRepo(spec.Image)
		specs[comp] = spec
	}
	return specs, nil
}

// applyComponentDetail records per-component digests on the receipt
// and mirrors the primary (dash) component at the top level.
func applyComponentDetail(rc *Receipt, specs map[string]ComponentSpec,
	supported []string) {
	if len(specs) == 0 {
		return
	}
	rc.ComponentsDetail = map[string]ComponentDetail{}
	rc.ComponentDigests = map[string]string{}
	for _, comp := range supported {
		spec, ok := specs[comp]
		if !ok {
			continue
		}
		rc.ComponentsDetail[comp] = ComponentDetail{
			Image: spec.Image, Digest: spec.Digest,
			PreviousDigest: spec.PreviousDigest, Container: spec.Container,
		}
		rc.ComponentDigests[comp] = spec.Digest
	}
	if spec, ok := specs[primaryComponent(supported)]; ok {
		rc.Image, rc.Digest, rc.PreviousDigest =
			spec.Image, spec.Digest, spec.PreviousDigest
	}
}

// preDigestOf derives the pre-ticket running digest for Decide:
// a todo component's recorded/spec previous digest that differs
// from both its own target and the primary target (else Decide
// would fake a noop). Empty means missing evidence (unknown).
func preDigestOf(st State, todo []string,
	specs map[string]ComponentSpec, primaryDigest string) string {
	for _, comp := range todo {
		for _, d := range []string{
			st.Components[comp].Digest, specs[comp].PreviousDigest} {
			if d != "" && d != specs[comp].Digest && d != primaryDigest {
				return d
			}
		}
	}
	return ""
}

func (a *Agent) process(ctx context.Context, t ClaimTicket) Receipt {
	rc := Receipt{
		TicketID: t.TicketID, RowID: t.RowID, Trunk: t.Trunk, SHA: t.SHA,
		Image: t.Image, Digest: t.Digest, PreviousDigest: t.PreviousDigest,
		UnsupportedComponents: append([]string{}, t.UnsupportedComponents...),
	}
	if t.Kind != "" && t.Kind != "pipeline_deploy_claim" {
		rc.Status, rc.Reason = "rejected", "unknown claim kind "+t.Kind
		return a.finishWithEvents(rc, t, []pipelinedeploy.StageEvent{
			stageEvent("rejected", "fail", EventRejected)})
	}
	if a.ExpectedTrunk != "" && t.Trunk != a.ExpectedTrunk {
		rc.Status = "rejected"
		rc.Reason = fmt.Sprintf("trunk %q != expected trunk %q",
			t.Trunk, a.ExpectedTrunk)
		return a.finishWithEvents(rc, t, []pipelinedeploy.StageEvent{
			stageEvent("trunk_mismatch", "fail", EventTrunkMismatch)})
	}
	supported, unsupported := a.partition(t)
	rc.Components = supported
	rc.UnsupportedComponents = unsupported
	if len(supported) == 0 {
		rc.Status = "unsupported"
		rc.Reason = "no supported component (mcp/unknown have no deploy path)"
		return a.finishWithEvents(rc, t, []pipelinedeploy.StageEvent{
			stageEvent("unsupported", "unknown", EventUnsupported)})
	}
	specs, err := a.resolveComponents(ctx, t, supported)
	applyComponentDetail(&rc, specs, supported)
	if err != nil {
		rc.Status, rc.Reason = "rejected", err.Error()
		return a.finishWithEvents(rc, t, []pipelinedeploy.StageEvent{
			stageEvent("rejected", "fail", EventRejected)})
	}
	// Effective ticket mirrors the primary (dash) component for
	// Decide/canary; each component still deploys its own digest.
	primary := specs[primaryComponent(supported)]
	t.Image, t.Digest, t.PreviousDigest =
		primary.Image, primary.Digest, primary.PreviousDigest

	st := a.loadState()
	var todo []string
	for _, comp := range supported {
		if st.Components[comp].Digest != specs[comp].Digest {
			todo = append(todo, comp)
		}
	}
	if len(todo) == 0 {
		rc.Canary = a.canary(ctx, t)
		dec := decideTicket(t, t.Digest, t.Digest, rc.Canary)
		rc.Decision = string(dec.Action)
		if allTrue(rc.Canary) {
			rc.Event, rc.Status, rc.Noop = EventDeployOK, "noop", true
			return a.finishWithEvents(rc, t, dec.Events)
		}
		// Decide noop ignores canary; a failed canary on the
		// running digest must not leave a pass pipeline_noop.
		rc.Status, rc.Noop = "noop_canary_failed", true
		rc.Reason = "same digest already deployed but canary failed: " +
			failedChecks(rc.Canary)
		return a.finishWithEvents(rc, t, []pipelinedeploy.StageEvent{
			{Stage: "canary", Transition: "three_checks",
				Verdict: "fail", Keyword: "pipeline_noop_canary_failed"}})
	}

	preDigest := preDigestOf(st, todo, specs, t.Digest)
	var done []deployedComp
	for _, comp := range todo {
		spec := specs[comp]
		dc, err := a.deployOne(ctx, t, comp, spec)
		if dc != nil {
			done = append(done, *dc)
		}
		if err != nil {
			a.rollback(ctx, done)
			rc.Reason = err.Error()
			if len(done) > 0 {
				dec := decideTicket(t, preDigest, t.Digest,
					map[string]bool{"healthz": false})
				rc.Decision = string(dec.Action)
				rc.Event, rc.Status = EventRollback, "rolled_back"
				return a.finishWithEvents(rc, t, dec.Events)
			}
			rc.Status = "failed"
			return a.finishWithEvents(rc, t, []pipelinedeploy.StageEvent{
				stageEvent("failed", "fail", EventFailed)})
		}
	}

	rc.Canary = a.canary(ctx, t)
	dec := decideTicket(t, preDigest, t.Digest, rc.Canary)
	rc.Decision = string(dec.Action)
	switch dec.Action {
	case pipelinedeploy.ActionDeploy:
		// judged below after state save
	case pipelinedeploy.ActionRollback:
		a.rollback(ctx, done)
		rc.Event, rc.Status = EventRollback, "rolled_back"
		rc.Reason = "canary failed: " + failedChecks(rc.Canary)
		return a.finishWithEvents(rc, t, dec.Events)
	default: // unknown: missing pre-digest evidence (first deploy)
		if !allTrue(rc.Canary) {
			a.rollback(ctx, done)
			rc.Event, rc.Status = EventRollback, "rolled_back"
			rc.Reason = "canary failed: " + failedChecks(rc.Canary)
			return a.finishWithEvents(rc, t, append(dec.Events,
				stageEvent("rollback", "fail", EventRollback)))
		}
		// Canary passed on the target digest but Decide lacks
		// pre-digest evidence: record state, stay UNKNOWN on the
		// gate surface, stop the chain. Never fake deploy_ok.
		a.recordDeployed(&st, done, t)
		if err := a.saveState(st); err != nil {
			rc.Status, rc.Reason = "failed", "save state: "+err.Error()
			return a.finishWithEvents(rc, t, []pipelinedeploy.StageEvent{
				stageEvent("failed", "fail", EventFailed)})
		}
		rc.Status = "deployed_unknown"
		rc.Reason = dec.Reason
		return a.finishWithEvents(rc, t, dec.Events)
	}
	a.recordDeployed(&st, done, t)
	if err := a.saveState(st); err != nil {
		rc.Status, rc.Reason = "failed", "save state: "+err.Error()
		return a.finishWithEvents(rc, t, []pipelinedeploy.StageEvent{
			stageEvent("failed", "fail", EventFailed)})
	}
	rc.Event, rc.Status = EventDeployOK, "deployed"
	return a.finishWithEvents(rc, t, dec.Events)
}

// specDigest is the component's own digest, falling back to the
// ticket digest only for direct callers that bypass resolution.
func specDigest(spec ComponentSpec, t ClaimTicket) string {
	if spec.Digest != "" {
		return spec.Digest
	}
	return t.Digest
}

// recordDeployed marks each deployed component at its own digest.
func (a *Agent) recordDeployed(st *State, done []deployedComp, t ClaimTicket) {
	for _, dc := range done {
		st.Components[dc.comp] = ComponentState{
			Digest: specDigest(dc.spec, t), Container: dc.spec.Container,
			UpdatedAt: a.now().UTC().Format(time.RFC3339),
		}
	}
	st.LastEvent, st.LastTicketID = EventDeployOK, t.TicketID
}

// deployOne pulls image@digest and swaps one container, keeping the old
// as <name>-bak. A non-nil deployedComp is returned once the old
// container has been renamed, so the caller can roll back.
func (a *Agent) deployOne(ctx context.Context, t ClaimTicket, comp string,
	spec ComponentSpec) (*deployedComp, error) {
	ref := imageRepo(spec.Image) + "@" + specDigest(spec, t)
	if _, err := a.Runner.Run(ctx, "docker", "pull", ref); err != nil {
		return nil, fmt.Errorf("pull %s: %w", ref, err)
	}
	dc := &deployedComp{comp: comp, spec: spec}
	name := spec.Container
	bak := name + "-bak"
	exists := a.containerExists(ctx, name)
	var copied *copiedRun
	if exists && len(spec.RunArgs) == 0 {
		// No run_args override: copy the live container's full
		// run parameters before it is renamed to bak.
		var skipEnv map[string]bool
		if isDashComponent(comp, spec) {
			skipEnv = envFileKeys(dashEnvFiles(t))
		}
		copied = a.inspectCopy(ctx, name, skipEnv)
	}
	if exists {
		if a.containerExists(ctx, bak) {
			_, _ = a.Runner.Run(ctx, "docker", "stop", bak)
			if _, err := a.Runner.Run(ctx, "docker", "rm", bak); err != nil {
				return nil, fmt.Errorf("remove old bak %s: %w", bak, err)
			}
		}
		_, _ = a.Runner.Run(ctx, "docker", "stop", name)
		if _, err := a.Runner.Run(ctx, "docker", "rename", name, bak); err != nil {
			return nil, fmt.Errorf("rename %s to %s: %w", name, bak, err)
		}
		dc.had = true
	}
	args := dockerRunArgs(t, comp, spec, ref, copied)
	if _, err := a.Runner.Run(ctx, "docker", args...); err != nil {
		return dc, fmt.Errorf("run %s: %w", name, err)
	}
	return dc, nil
}

// dockerRunArgs builds the digest-pinned run argv. Dash always
// carries both env files (dash.env password gate + account-node.env
// login state) so rebuilds never lose them. copied (inspect-copy of
// the live container) supplies full params when no run_args override
// was given; an explicit spec.Command wins over the copied command.
func dockerRunArgs(t ClaimTicket, comp string, spec ComponentSpec,
	ref string, copied *copiedRun) []string {
	restart := "unless-stopped"
	if copied != nil && copied.Restart != "" {
		restart = copied.Restart
	}
	args := []string{"run", "-d", "--name", spec.Container,
		"--restart", restart}
	if isDashComponent(comp, spec) {
		for _, f := range dashEnvFiles(t) {
			args = append(args, "--env-file", f)
		}
	}
	if copied != nil {
		args = append(args, copied.Args...)
	} else {
		args = append(args, spec.RunArgs...)
	}
	args = append(args, ref)
	if spec.Command != nil {
		return append(args, spec.Command...)
	}
	if copied != nil {
		return append(args, copied.Command...)
	}
	return args
}

func (a *Agent) containerExists(ctx context.Context, name string) bool {
	_, err := a.Runner.Run(ctx, "docker", "inspect", name)
	return err == nil
}

// rollback stops/removes new containers and restores bak containers.
func (a *Agent) rollback(ctx context.Context, done []deployedComp) {
	for i := len(done) - 1; i >= 0; i-- {
		name := done[i].spec.Container
		_, _ = a.Runner.Run(ctx, "docker", "stop", name)
		_, _ = a.Runner.Run(ctx, "docker", "rm", name)
		if done[i].had {
			bak := name + "-bak"
			if _, err := a.Runner.Run(ctx, "docker", "rename", bak, name); err == nil {
				_, _ = a.Runner.Run(ctx, "docker", "start", name)
			}
		}
	}
}

// canary runs the ticket's checks (default healthz/dash/true_row) with
// retries. Unknown check names fail closed.
func (a *Agent) canary(ctx context.Context, t ClaimTicket) map[string]bool {
	checks := t.CanaryChecks
	if len(checks) == 0 {
		checks = []string{"healthz", "dash", "true_row"}
	}
	attempts := a.CanaryAttempts
	if attempts <= 0 {
		attempts = 5
	}
	sleep := a.Sleep
	if sleep == nil {
		sleep = time.Sleep
	}
	result := map[string]bool{}
	for _, check := range checks {
		ok := false
		for i := 0; i < attempts && !ok; i++ {
			if i > 0 {
				sleep(a.CanaryInterval)
			}
			ok = a.canaryOne(ctx, check)
		}
		result[check] = ok
	}
	return result
}

func (a *Agent) canaryOne(ctx context.Context, check string) bool {
	fetch := a.Fetch
	if fetch == nil {
		fetch = HTTPFetcher
	}
	switch check {
	case "healthz":
		status, _, err := fetch(ctx, a.HealthzURL)
		return err == nil && status == http.StatusOK
	case "dash":
		status, body, err := fetch(ctx, a.DashURL)
		if err != nil || (status != http.StatusOK && status != http.StatusUnauthorized) {
			return false
		}
		if a.DashNeedle == "" {
			return len(body) > 0
		}
		return strings.Contains(body, a.DashNeedle)
	case "true_row":
		// Persistent-surface probe: the receipt directory must accept
		// and read back the true-row keyword (receipts land there).
		if err := os.MkdirAll(a.ReceiptDir, 0o755); err != nil {
			return false
		}
		probe := filepath.Join(a.ReceiptDir, ".true-row-probe")
		if err := os.WriteFile(probe, []byte(EventDeployOK+"\n"), 0o644); err != nil {
			return false
		}
		data, err := os.ReadFile(probe)
		_ = os.Remove(probe)
		return err == nil && strings.Contains(string(data), EventDeployOK)
	default:
		return false
	}
}

func contains(list []string, s string) bool {
	for _, v := range list {
		if v == s {
			return true
		}
	}
	return false
}

func allTrue(m map[string]bool) bool {
	for _, v := range m {
		if !v {
			return false
		}
	}
	return true
}

func failedChecks(m map[string]bool) string {
	var bad []string
	for k, v := range m {
		if !v {
			bad = append(bad, k)
		}
	}
	sort.Strings(bad)
	return strings.Join(bad, ",")
}

// StatusLine is the human-pointable deploy status (S6): digest short
// code + canary badge; noop/idle wording stays neutral (S8).
func StatusLine(rc Receipt) string {
	short := rc.Digest
	if len(short) > 19 {
		short = short[:19]
	}
	switch rc.Status {
	case "noop":
		return fmt.Sprintf("pipeline: 无变化（同 digest %s）canary %s",
			short, canaryBadge(rc.Canary))
	case "deployed":
		return fmt.Sprintf("%s %s %s canary %s",
			EventDeployOK, rc.Trunk, short, canaryBadge(rc.Canary))
	case "rolled_back":
		return fmt.Sprintf("%s %s %s reason=%s",
			EventRollback, rc.Trunk, short, rc.Reason)
	case "unsupported":
		return "pipeline: unsupported " +
			strings.Join(rc.UnsupportedComponents, ",")
	default:
		return strings.TrimSpace(fmt.Sprintf("pipeline: %s %s %s",
			rc.Status, short, rc.Reason))
	}
}

func canaryBadge(m map[string]bool) string {
	if len(m) == 0 {
		return "n/a"
	}
	var parts []string
	for _, k := range []string{"healthz", "dash", "true_row"} {
		if v, ok := m[k]; ok {
			mark := "ok"
			if !v {
				mark = "FAIL"
			}
			parts = append(parts, k+"="+mark)
		}
	}
	return strings.Join(parts, " ")
}

// Config wires the agent from environment (production caller: cmd).
type Config struct {
	SourceKind string
	ClaimDir   string
	ReceiptDir string
	StatePath  string
	// GateEventsPath is the append-only gate_events.jsonl surface;
	// empty defaults next to receipts. ExpectedTrunk, when set,
	// rejects tickets for another trunk (dual-trunk isolation).
	GateEventsPath string
	ExpectedTrunk  string
	DisableFile    string
	Disabled       bool
	HealthzURL     string
	DashURL        string
	DashNeedle     string
	BrokerURL      string
	Once           bool
	Interval       time.Duration
}

// ConfigFromEnv reads DEPLOY_AGENT_* settings with production defaults.
func ConfigFromEnv(getenv func(string) string) Config {
	base := "/home/collin/.local/state/bridge/deploy-agent"
	cfg := Config{
		SourceKind:     "file",
		ClaimDir:       filepath.Join(base, "claims"),
		ReceiptDir:     filepath.Join(base, "receipts"),
		StatePath:      filepath.Join(base, "state.json"),
		GateEventsPath: filepath.Join(base, "gate_events.jsonl"),
		DisableFile:    filepath.Join(base, "disabled"),
		HealthzURL:     "http://127.0.0.1:8767/healthz",
		DashURL:        "http://127.0.0.1:8767/",
		Interval:       30 * time.Second,
	}
	for _, override := range []struct {
		env string
		dst *string
	}{
		{"DEPLOY_AGENT_SOURCE", &cfg.SourceKind},
		{"DEPLOY_AGENT_CLAIM_DIR", &cfg.ClaimDir},
		{"DEPLOY_AGENT_RECEIPT_DIR", &cfg.ReceiptDir},
		{"DEPLOY_AGENT_STATE", &cfg.StatePath},
		{"DEPLOY_AGENT_GATE_EVENTS", &cfg.GateEventsPath},
		{"DEPLOY_AGENT_TRUNK", &cfg.ExpectedTrunk},
		{"DEPLOY_AGENT_DISABLE_FILE", &cfg.DisableFile},
		{"DEPLOY_AGENT_HEALTHZ_URL", &cfg.HealthzURL},
		{"DEPLOY_AGENT_DASH_URL", &cfg.DashURL},
	} {
		if v := getenv(override.env); v != "" {
			*override.dst = v
		}
	}
	cfg.DashNeedle = getenv("DEPLOY_AGENT_DASH_NEEDLE")
	cfg.BrokerURL = getenv("DEPLOY_AGENT_BROKER_URL")
	cfg.Disabled = getenv("DEPLOY_AGENT_DISABLED") == "1"
	cfg.Once = getenv("DEPLOY_AGENT_ONCE") == "1"
	if v := getenv("DEPLOY_AGENT_INTERVAL"); v != "" {
		if d, err := time.ParseDuration(v); err == nil && d > 0 {
			cfg.Interval = d
		}
	}
	return cfg
}

// NewAgent builds the production agent for this config.
func (c Config) NewAgent() *Agent {
	var src ClaimSource
	if c.SourceKind == "broker" {
		src = &BrokerClaimSource{Endpoint: c.BrokerURL}
	} else {
		src = &FileClaimSource{Dir: c.ClaimDir}
	}
	return &Agent{
		Source: src, Runner: ExecRunner{}, Registry: DefaultRegistry(),
		ReceiptDir: c.ReceiptDir, StatePath: c.StatePath,
		GateEventsPath: c.GateEventsPath, ExpectedTrunk: c.ExpectedTrunk,
		Disabled: c.Disabled, DisableFile: c.DisableFile,
		HealthzURL: c.HealthzURL, DashURL: c.DashURL, DashNeedle: c.DashNeedle,
		Fetch: HTTPFetcher, CanaryAttempts: 5, CanaryInterval: 3 * time.Second,
	}
}
