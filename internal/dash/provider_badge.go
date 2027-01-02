package dash

// Provider fallback badge/envelope presentation (provider-fallback 2027-01-02).
// The badge and data_envelope entry are read-only projections of persisted
// channel_probe / Decide evidence. They never re-run Decide or preflight and
// never rewrite the STABLE_MODEL binding.

import (
	"fmt"
	"html"
	"strings"
	"time"
)

const providerFreshWindow = 5 * time.Minute

// ProviderAttempt is one persisted provider probe attempt.
type ProviderAttempt struct {
	Provider       string `json:"provider"`
	Classification string `json:"classification"`
}

// ProviderEvidence is the persisted provider-fallback evidence passed into the
// dash presentation layer. Effective/Fallback/AllDown come from Decide; the
// presentation only formats them.
type ProviderEvidence struct {
	Source             string            `json:"source"`
	Injected           bool              `json:"injected"`
	TickerEnabled      bool              `json:"ticker_enabled"`
	Primary            string            `json:"primary"`
	Effective          string            `json:"effective"`
	ObservedAt         time.Time         `json:"observed_at"`
	Now                time.Time         `json:"now"`
	StableModel        string            `json:"stable_model"`
	TransientThreshold int               `json:"transient_threshold"`
	TransientFailures  int               `json:"transient_failures"`
	AllDown            bool              `json:"all_down"`
	Fallback           bool              `json:"fallback"`
	Chain              []string          `json:"chain,omitempty"`
	Attempts           []ProviderAttempt `json:"attempts,omitempty"`
}

// ProviderBadge is the rendered overview badge state.
type ProviderBadge struct {
	Status   string
	Tone     string
	Text     string
	Provider string
	Fallback bool
	Red      bool
}

func isForbiddenProviderToken(v string) bool {
	low := strings.ToLower(v)
	return strings.Contains(low, "-1214") || strings.Contains(low, "subq")
}

func safeProviderToken(v string) string {
	if isForbiddenProviderToken(v) {
		return ""
	}
	return v
}

func providerEvidenceStale(ev ProviderEvidence) bool {
	if ev.ObservedAt.IsZero() || ev.Now.IsZero() {
		return ev.ObservedAt.IsZero() && !ev.Now.IsZero()
	}
	return ev.Now.Sub(ev.ObservedAt) > providerFreshWindow
}

// BuildProviderBadge maps persisted provider evidence to the overview badge.
func BuildProviderBadge(ev ProviderEvidence) ProviderBadge {
	if !ev.Injected || !ev.TickerEnabled {
		return ProviderBadge{
			Status: "no_data", Tone: "neutral",
			Text: "provider 探针未注入",
		}
	}
	if providerEvidenceStale(ev) {
		return ProviderBadge{
			Status: "unknown", Tone: "neutral",
			Text: "provider UNKNOWN（探针快照过期）",
		}
	}
	if ev.AllDown {
		return ProviderBadge{
			Status: "error", Tone: "error", Red: true,
			Text: "provider 全挂",
		}
	}
	primary := safeProviderToken(ev.Primary)
	effective := safeProviderToken(ev.Effective)
	fallback := ev.Fallback ||
		(effective != "" && primary != "" && effective != primary)
	if fallback {
		name := effective
		if name == "" {
			name = primary
		}
		return ProviderBadge{
			Status: "fallback", Tone: "warn", Fallback: true,
			Provider: name,
			Text:     fmt.Sprintf("生效 provider=%s (fallback)", name),
		}
	}
	// Single transient failure below threshold does not switch: persisted
	// effective stays authoritative until Decide changes it.
	name := effective
	if name == "" {
		name = primary
	}
	return ProviderBadge{
		Status: "ok", Tone: "ok",
		Provider: name,
		Text:     fmt.Sprintf("生效 provider=%s", name),
	}
}

func filteredProviderAttempts(attempts []ProviderAttempt) []map[string]string {
	out := make([]map[string]string, 0, len(attempts))
	for _, a := range attempts {
		if isForbiddenProviderToken(a.Provider) ||
			isForbiddenProviderToken(a.Classification) {
			continue
		}
		out = append(out, map[string]string{
			"provider":       a.Provider,
			"classification": a.Classification,
		})
	}
	return out
}

// ProviderEnvelopeEntry builds the provider_fallback data_envelope entry from
// persisted evidence only.
func ProviderEnvelopeEntry(ev ProviderEvidence) map[string]any {
	b := BuildProviderBadge(ev)
	source := ev.Source
	if source == "" {
		source = "provider_fallback"
	}
	effective := ""
	if b.Status != "unknown" && b.Status != "error" && b.Status != "no_data" {
		effective = safeProviderToken(ev.Effective)
	}
	entry := map[string]any{
		"kind":         "provider_fallback",
		"source":       source,
		"status":       b.Status,
		"tone":         b.Tone,
		"text":         b.Text,
		"primary":      safeProviderToken(ev.Primary),
		"effective":    effective,
		"stable_model": ev.StableModel,
		"fallback":     b.Fallback,
		"red":          b.Red,
		"no_data":      b.Status == "no_data",
		"attempts":     filteredProviderAttempts(ev.Attempts),
		"keywords":     []string{"provider-badge", "provider_fallback"},
	}
	return entry
}

// ProviderBadgeHTML renders the overview badge render object. Expected no-data
// stays neutral (no red/error or badge class that could read as a fault).
func ProviderBadgeHTML(ev ProviderEvidence) string {
	b := BuildProviderBadge(ev)
	if b.Status == "no_data" {
		return `<span id="providerStatus" class="provider-pill neutral">` +
			html.EscapeString(b.Text) + `</span>`
	}
	class := "provider-badge " + b.Tone
	if b.Red {
		class += " error"
	}
	return `<span id="providerBadge" class="` + html.EscapeString(class) +
		`">` + html.EscapeString(b.Text) + `</span>`
}

// ProviderBlocked reports whether persisted evidence is a real all-down block.
func ProviderBlocked(ev ProviderEvidence) bool {
	return BuildProviderBadge(ev).Status == "error"
}
