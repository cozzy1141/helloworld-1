package credbroker

import (
	"fmt"
	"os"
	"strings"

	"github.com/stickland1101/bridge/internal/logx"
)

// restrictedRefAllowNamespaces are retired writable namespaces. New
// capabilities must not be minted for them; existing grants keep their
// current authorization behaviour (the lane ceiling already denies pushes).
var restrictedRefAllowNamespaces = []string{
	"refs/heads/investigate/",
	"refs/heads/report/",
	"refs/heads/audit/",
	"refs/heads/probe/",
}

// RefRestrictMode is the transition switch for the new issuance check.
type RefRestrictMode string

const (
	// RefRestrictOff disables the check entirely (emergency rollback).
	RefRestrictOff RefRestrictMode = "off"
	// RefRestrictShadow warns but does not change issuance (default).
	RefRestrictShadow RefRestrictMode = "shadow"
	// RefRestrictEnforce refuses new grants that name a retired namespace.
	RefRestrictEnforce RefRestrictMode = "enforce"
)

// ParseRefRestrictMode accepts the env spellings. An unknown value falls back
// to shadow with ok=false: a typo must never silently enable enforcement or
// disable the check.
func ParseRefRestrictMode(raw string) (RefRestrictMode, bool) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "", "shadow":
		return RefRestrictShadow, true
	case "off", "0", "false", "no":
		return RefRestrictOff, true
	case "enforce", "1", "true", "yes":
		return RefRestrictEnforce, true
	default:
		return RefRestrictShadow, false
	}
}

// RefRestrictModeFromEnv reads BRIDGE_REF_ALLOW_RESTRICTED. The default is
// shadow: warn only, so a rollout cannot break issuance unexpectedly.
func RefRestrictModeFromEnv() RefRestrictMode {
	mode, ok := ParseRefRestrictMode(os.Getenv("BRIDGE_REF_ALLOW_RESTRICTED"))
	if !ok {
		logx.Default().Warn("invalid BRIDGE_REF_ALLOW_RESTRICTED; using shadow",
			"value", os.Getenv("BRIDGE_REF_ALLOW_RESTRICTED"))
	}
	return mode
}

// restrictedRefAllowHitsForPattern reports which retired namespaces a
// ref_allow pattern can match. A probe ref is used so broad patterns such as
// refs/heads/* are caught as well as exact prefixes.
func restrictedRefAllowHitsForPattern(pattern string) []string {
	var out []string
	for _, ns := range restrictedRefAllowNamespaces {
		if matchRef(pattern, ns+"lane") || matchRef(pattern, strings.TrimSuffix(ns, "/")) {
			out = append(out, ns)
		}
	}
	return out
}

// RestrictedRefAllowHits returns the retired namespaces a grant can reach.
func RestrictedRefAllowHits(g Grant) []string {
	seen := map[string]bool{}
	var out []string
	for _, pat := range g.RefAllow {
		for _, ns := range restrictedRefAllowHitsForPattern(pat) {
			if !seen[ns] {
				seen[ns] = true
				out = append(out, ns)
			}
		}
	}
	return out
}

// ApplyRestrictedRefAllow is the single decision point for the transition
// switch. In shadow it logs and returns nil; in enforce it refuses the grant.
func ApplyRestrictedRefAllow(g Grant, mode RefRestrictMode) error {
	hits := RestrictedRefAllowHits(g)
	if len(hits) == 0 {
		return nil
	}
	switch mode {
	case RefRestrictOff:
		return nil
	case "", RefRestrictShadow:
		for _, ns := range hits {
			logx.Default().Warn("ref_allow targets a retired namespace (shadow: not blocking)",
				"namespace", ns, "grant", g.Entry)
		}
		return nil
	case RefRestrictEnforce:
		return fmt.Errorf("cred-broker: grant %q ref_allow targets retired namespace %s; use fix/* or feat/* (BRIDGE_REF_ALLOW_RESTRICTED=shadow only warns)",
			g.Entry, strings.Join(hits, ","))
	default:
		return fmt.Errorf("cred-broker: unknown ref restriction mode %q", mode)
	}
}
