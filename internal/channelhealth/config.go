package channelhealth

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

// Channel is one configurable model channel. Secret material is never stored
// here: APIKeyRef is an environment reference such as "$VAR", "${VAR}",
// "{env:VAR}" or "env:VAR".
type Channel struct {
	ID            string `json:"id"`
	Provider      string `json:"provider,omitempty"`
	BaseURL       string `json:"base_url"`
	Model         string `json:"model"`
	APIKeyRef     string `json:"api_key_ref"`
	UserAgent     string `json:"user_agent,omitempty"`
	SessionHeader string `json:"session_header,omitempty"`
	SessionID     string `json:"session_id,omitempty"`
	Paid          bool   `json:"paid,omitempty"`
	Placeholder   bool   `json:"placeholder,omitempty"`
}

// Config is the on-disk channel-health configuration.
type Config struct {
	Version        int                 `json:"version,omitempty"`
	StatePath      string              `json:"state_path,omitempty"`
	InboxRoot      string              `json:"inbox_root,omitempty"`
	LaneID         string              `json:"lane_id,omitempty"`
	FreshnessS     int64               `json:"freshness_s,omitempty"`
	AuthCooldownS  int64               `json:"auth_cooldown_s,omitempty"`
	ShortCooldownS int64               `json:"short_cooldown_s,omitempty"`
	MaxCooldownS   int64               `json:"max_cooldown_s,omitempty"`
	ProbeTimeoutS  int64               `json:"probe_timeout_s,omitempty"`
	Channels       []Channel           `json:"channels,omitempty"`
	Chains         map[string][]string `json:"chains,omitempty"`
}

var idRe = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`)

func trimSpace(s string) string { return strings.TrimSpace(s) }
func hasPrefixFold(s, p string) bool {
	return len(s) >= len(p) && strings.EqualFold(s[:len(p)], p)
}

// DefaultConfig returns the three placeholder channels and default chains.
// Bindings are placeholders / env references; no real credential is embedded.
func DefaultConfig() Config {
	return Config{
		Version:        1,
		LaneID:         DefaultLaneID,
		FreshnessS:     int64(DefaultFreshness / time.Second),
		AuthCooldownS:  int64(DefaultAuthCooldown / time.Second),
		ShortCooldownS: int64(DefaultShortCooldown / time.Second),
		MaxCooldownS:   int64(DefaultMaxCooldown / time.Second),
		ProbeTimeoutS:  int64(DefaultProbeTimeout / time.Second),
		Channels: []Channel{
			{
				ID: "DS", Provider: "gptload",
				BaseURL: "https://gptload.stickland.top/v1",
				Model:   "deepseek-v4.1-flash", APIKeyRef: "$COMMAND_CODE_GPTLOAD_API_KEY",
				Paid: true,
			},
			{
				ID: "subq", Provider: "subq",
				BaseURL: "$BRIDGE_CHANNEL_SUBQ_BASE_URL",
				Model:   "$BRIDGE_CHANNEL_SUBQ_MODEL", APIKeyRef: "$BRIDGE_CHANNEL_SUBQ_API_KEY",
				Placeholder: true,
			},
			{
				ID: "TEMP_MODEL", Provider: "temp_model",
				BaseURL: "$BRIDGE_CHANNEL_TEMP_MODEL_BASE_URL",
				Model:   "$BRIDGE_CHANNEL_TEMP_MODEL_MODEL", APIKeyRef: "$BRIDGE_CHANNEL_TEMP_MODEL_API_KEY",
				Placeholder: true,
			},
		},
		Chains: map[string][]string{
			string(TaskP0):     {"DS", "subq", "TEMP_MODEL"},
			string(TaskNormal): {"TEMP_MODEL", "subq", "DS"},
			string(TaskVolume): {"subq", "TEMP_MODEL", "DS"},
		},
	}
}

// DefaultStatePath is <BRIDGE_STATE_DIR or ~/.local/state/bridge>/channel-health.json.
func DefaultStatePath() string {
	if v := strings.TrimSpace(os.Getenv("BRIDGE_CHANNEL_HEALTH_STATE")); v != "" {
		return v
	}
	if v := strings.TrimSpace(os.Getenv("BRIDGE_STATE_DIR")); v != "" {
		return filepath.Join(v, DefaultStateFileName)
	}
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return filepath.Join(".local", "state", "bridge", DefaultStateFileName)
	}
	return filepath.Join(home, ".local", "state", "bridge", DefaultStateFileName)
}

// EffectiveStatePath resolves config override -> env -> default.
func (c *Config) EffectiveStatePath() string {
	if c != nil && strings.TrimSpace(c.StatePath) != "" {
		return strings.TrimSpace(c.StatePath)
	}
	return DefaultStatePath()
}

// LoadConfig reads a JSON config. An empty path yields defaults. Missing file
// is an error for an explicit path; missing state file later is empty state.
func LoadConfig(path string) (*Config, []string, error) {
	cfg := DefaultConfig()
	path = strings.TrimSpace(path)
	if path != "" {
		raw, err := os.ReadFile(path)
		if err != nil {
			return nil, nil, fmt.Errorf("channel-health config: read %s: %w", path, err)
		}
		if err := json.Unmarshal(raw, &cfg); err != nil {
			return nil, nil, fmt.Errorf("channel-health config: decode %s: %w", path, err)
		}
	}
	warnings, err := validateAndNormalize(&cfg)
	if err != nil {
		return &cfg, warnings, err
	}
	return &cfg, warnings, nil
}

func validateAndNormalize(cfg *Config) ([]string, error) {
	var warnings []string
	var errs []string
	addErr := func(format string, a ...any) { errs = append(errs, fmt.Sprintf(format, a...)) }

	if cfg.Version == 0 {
		cfg.Version = 1
	}
	if cfg.LaneID == "" {
		cfg.LaneID = DefaultLaneID
	}
	if !idRe.MatchString(cfg.LaneID) {
		addErr("invalid lane_id %q", cfg.LaneID)
	}
	if cfg.FreshnessS <= 0 {
		cfg.FreshnessS = int64(DefaultFreshness / time.Second)
	}
	if cfg.AuthCooldownS <= 0 {
		cfg.AuthCooldownS = int64(DefaultAuthCooldown / time.Second)
	}
	if time.Duration(cfg.AuthCooldownS)*time.Second < MinAuthCooldown {
		addErr("auth_cooldown_s=%d is below minimum %d seconds (6h)", cfg.AuthCooldownS, int64(MinAuthCooldown/time.Second))
	}
	if cfg.ShortCooldownS <= 0 {
		cfg.ShortCooldownS = int64(DefaultShortCooldown / time.Second)
	}
	if cfg.MaxCooldownS <= 0 {
		cfg.MaxCooldownS = int64(DefaultMaxCooldown / time.Second)
	}
	if cfg.MaxCooldownS < cfg.ShortCooldownS {
		cfg.MaxCooldownS = cfg.ShortCooldownS
	}
	if cfg.ProbeTimeoutS <= 0 {
		cfg.ProbeTimeoutS = int64(DefaultProbeTimeout / time.Second)
	}
	if len(cfg.Channels) == 0 {
		addErr("channels must not be empty")
	}
	seen := map[string]bool{}
	for i := range cfg.Channels {
		ch := &cfg.Channels[i]
		ch.ID = strings.TrimSpace(ch.ID)
		ch.Provider = strings.TrimSpace(ch.Provider)
		ch.BaseURL = strings.TrimSpace(ch.BaseURL)
		ch.Model = strings.TrimSpace(ch.Model)
		ch.APIKeyRef = strings.TrimSpace(ch.APIKeyRef)
		ch.UserAgent = strings.TrimSpace(ch.UserAgent)
		ch.SessionHeader = strings.TrimSpace(ch.SessionHeader)
		ch.SessionID = strings.TrimSpace(ch.SessionID)
		if ch.ID == "" || !idRe.MatchString(ch.ID) {
			addErr("channel[%d] invalid id %q", i, ch.ID)
			continue
		}
		if seen[ch.ID] {
			addErr("duplicate channel id %q", ch.ID)
		}
		seen[ch.ID] = true
		if ch.UserAgent == "" {
			ch.UserAgent = DefaultUserAgent
		}
		if ch.SessionHeader == "" {
			ch.SessionHeader = DefaultSessionHeader
		}
		if ch.SessionID == "" {
			ch.SessionID = DefaultSessionID
		}
		if ch.ID == "DS" && !ch.Paid && i == 0 {
			// keep explicit default intent; DS is the paid channel unless config
			// explicitly constructs a different channel set.
		}
		if ch.BaseURL == "" {
			addErr("channel %s: base_url required", ch.ID)
		}
		if ch.Model == "" {
			addErr("channel %s: model required", ch.ID)
		}
		if IsForbiddenModel(ch.Model) || IsForbiddenModel(ch.CanonicalModelRef()) {
			msg := fmt.Sprintf("FORBIDDEN model %s rejected in channel %s", ForbiddenModel, ch.ID)
			warnings = append(warnings, msg)
			errs = append(errs, msg)
		}
		if ch.APIKeyRef == "" {
			addErr("channel %s: api_key_ref required (environment reference only)", ch.ID)
		} else if _, err := parseEnvRef(ch.APIKeyRef); err != nil {
			addErr("channel %s: api_key_ref must be an environment reference ($VAR, ${VAR}, {env:VAR}, env:VAR), not a literal secret", ch.ID)
		}
	}
	if len(cfg.Chains) == 0 {
		cfg.Chains = DefaultConfig().Chains
	}
	defaultChains := DefaultConfig().Chains
	for _, k := range []string{string(TaskP0), string(TaskNormal), string(TaskVolume)} {
		if _, ok := cfg.Chains[k]; !ok {
			cfg.Chains[k] = defaultChains[k]
		}
	}
	for k, chain := range cfg.Chains {
		if k != string(TaskP0) && k != string(TaskNormal) && k != string(TaskVolume) {
			addErr("unknown chain class %q", k)
		}
		if len(chain) == 0 {
			addErr("chain %s is empty", k)
		}
		for _, id := range chain {
			if IsForbiddenModel(id) {
				msg := fmt.Sprintf("FORBIDDEN model %s rejected in chain %s", ForbiddenModel, k)
				warnings = append(warnings, msg)
				errs = append(errs, msg)
			}
			if !seen[id] {
				addErr("chain %s references unknown channel %q", k, id)
			}
		}
	}
	if len(errs) > 0 {
		return warnings, fmt.Errorf("channel-health config invalid: %s", strings.Join(errs, "; "))
	}
	return warnings, nil
}

// IsForbiddenModel reports whether s names the forbidden 1214 model, with or
// without a provider prefix. It is deliberately case-insensitive.
func IsForbiddenModel(s string) bool {
	s = strings.ToLower(strings.TrimSpace(s))
	if s == "" {
		return false
	}
	if strings.Contains(s, ForbiddenModel) {
		return true
	}
	if i := strings.LastIndex(s, "/"); i >= 0 {
		return strings.TrimSpace(s[i+1:]) == ForbiddenModel
	}
	return false
}

// parseEnvRef accepts $VAR, ${VAR}, {env:VAR}, env:VAR. The returned variable
// name is validated; no value is read here.
func parseEnvRef(ref string) (string, error) {
	ref = strings.TrimSpace(ref)
	var name string
	switch {
	case strings.HasPrefix(ref, "${") && strings.HasSuffix(ref, "}"):
		name = ref[2 : len(ref)-1]
	case strings.HasPrefix(ref, "$"):
		name = ref[1:]
	case strings.HasPrefix(ref, "{env:") && strings.HasSuffix(ref, "}"):
		name = ref[5 : len(ref)-1]
	case strings.HasPrefix(ref, "env:"):
		name = ref[4:]
	default:
		return "", fmt.Errorf("not an env reference")
	}
	name = strings.TrimSpace(name)
	if !envNameRe.MatchString(name) {
		return "", fmt.Errorf("invalid env var name")
	}
	return name, nil
}

var envNameRe = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)

func resolveBinding(raw string, lookup func(string) (string, bool)) (string, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", fmt.Errorf("empty binding")
	}
	if name, err := parseEnvRef(raw); err == nil {
		if lookup == nil {
			return "", fmt.Errorf("env lookup unavailable")
		}
		v, ok := lookup(name)
		if !ok || strings.TrimSpace(v) == "" {
			return "", fmt.Errorf("env %s unresolved", name)
		}
		return strings.TrimSpace(v), nil
	}
	if strings.HasPrefix(raw, "$") || strings.HasPrefix(raw, "{env:") || strings.HasPrefix(raw, "env:") {
		return "", fmt.Errorf("malformed env reference")
	}
	return raw, nil
}

// ResolveChannel resolves non-secret bindings and the env credential reference.
// Returned errors contain only variable names / codes, never secret values.
func ResolveChannel(ch Channel, lookup func(string) (string, bool)) (ResolvedChannel, error) {
	baseURL, err := resolveBinding(ch.BaseURL, lookup)
	if err != nil {
		return ResolvedChannel{}, fmt.Errorf("base_url %v", err)
	}
	model, err := resolveBinding(ch.Model, lookup)
	if err != nil {
		return ResolvedChannel{}, fmt.Errorf("model %v", err)
	}
	keyVar, err := parseEnvRef(ch.APIKeyRef)
	if err != nil {
		return ResolvedChannel{}, fmt.Errorf("api_key_ref must be env reference")
	}
	if lookup == nil {
		return ResolvedChannel{}, fmt.Errorf("credential env lookup unavailable")
	}
	secret, ok := lookup(keyVar)
	if !ok || strings.TrimSpace(secret) == "" {
		return ResolvedChannel{}, fmt.Errorf("credential env %s unresolved", keyVar)
	}
	ua := ch.UserAgent
	if ua == "" {
		ua = DefaultUserAgent
	}
	sh := ch.SessionHeader
	if sh == "" {
		sh = DefaultSessionHeader
	}
	sid := ch.SessionID
	if sid == "" {
		sid = DefaultSessionID
	}
	return ResolvedChannel{
		ID: ch.ID, Provider: ch.Provider, BaseURL: baseURL, Model: model,
		APIKey: strings.TrimSpace(secret), UserAgent: ua,
		SessionHeader: sh, SessionID: sid, Paid: ch.Paid,
	}, nil
}

// ChannelConfigHash hashes non-secret channel binding fields (including
// resolved non-secret baseURL/model, excluding the credential value/name
// value). It is used to expire auth_disabled after configuration changes.
func ChannelConfigHash(ch Channel, lookup func(string) (string, bool)) string {
	base := ch.BaseURL
	if v, err := resolveBinding(ch.BaseURL, lookup); err == nil {
		base = v
	}
	model := ch.Model
	if v, err := resolveBinding(ch.Model, lookup); err == nil {
		model = v
	}
	payload := struct {
		ID, Provider, Base, Model, APIKeyRef, UA, SH, SID string
		Paid                                              bool
	}{
		ch.ID, ch.Provider, base, model, ch.APIKeyRef, ch.UserAgent, ch.SessionHeader, ch.SessionID, ch.Paid,
	}
	b, _ := json.Marshal(payload)
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:16])
}
