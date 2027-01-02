package dash

// Provider fallback badge/envelope presentation (provider-fallback 2027-01-02).
// Read-only projection of persisted Decide evidence; never re-runs Decide.

import (
	"html"
	"time"
)

const providerFreshWindow = 5 * time.Minute

// ProviderAttempt is one persisted provider probe attempt.
type ProviderAttempt struct {
	Provider       string `json:"provider"`
	Classification string `json:"classification"`
}

// ProviderEvidence is persisted provider-fallback evidence for presentation.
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

// BuildProviderBadge maps persisted provider evidence to the overview badge.
func BuildProviderBadge(ev ProviderEvidence) ProviderBadge {
	if !ev.Injected || !ev.TickerEnabled {
		return ProviderBadge{Status: "no_data", Tone: "neutral", Text: "provider 探针未注入"}
	}
	if ev.Now.Sub(ev.ObservedAt) > providerFreshWindow {
		return ProviderBadge{Status: "unknown", Tone: "neutral", Text: "provider UNKNOWN（探针快照过期）"}
	}
	if ev.AllDown {
		return ProviderBadge{Status: "error", Tone: "error", Red: true, Text: "provider 全挂"}
	}
	if ev.Fallback {
		return ProviderBadge{
			Status: "fallback", Tone: "warn", Fallback: true, Provider: ev.Effective,
			Text: "生效 provider=" + ev.Effective + " (fallback)",
		}
	}
	return ProviderBadge{
		Status: "ok", Tone: "ok", Provider: ev.Effective,
		Text: "生效 provider=" + ev.Effective,
	}
}

// ProviderEnvelopeEntry builds the provider_fallback data_envelope entry.
func ProviderEnvelopeEntry(ev ProviderEvidence) map[string]any {
	b := BuildProviderBadge(ev)
	effective := ""
	if b.Status == "ok" || b.Status == "fallback" {
		effective = ev.Effective
	}
	attempts := make([]map[string]string, 0, len(ev.Attempts))
	for _, a := range ev.Attempts {
		attempts = append(attempts, map[string]string{
			"provider": a.Provider, "classification": a.Classification,
		})
	}
	return map[string]any{
		"kind":         "provider_fallback",
		"source":       ev.Source,
		"status":       b.Status,
		"tone":         b.Tone,
		"text":         b.Text,
		"primary":      ev.Primary,
		"effective":    effective,
		"stable_model": ev.StableModel,
		"fallback":     b.Fallback,
		"red":          b.Red,
		"no_data":      b.Status == "no_data",
		"attempts":     attempts,
		"keywords":     []string{"provider-badge", "provider_fallback"},
	}
}

// ProviderBadgeHTML renders the overview badge; expected no-data stays neutral.
func ProviderBadgeHTML(ev ProviderEvidence) string {
	b := BuildProviderBadge(ev)
	if b.Status == "no_data" {
		return `<span id="providerStatus" class="provider-pill neutral">` + html.EscapeString(b.Text) + `</span>`
	}
	return `<span id="providerBadge" class="provider-badge ` + b.Tone + `">` + html.EscapeString(b.Text) + `</span>`
}
