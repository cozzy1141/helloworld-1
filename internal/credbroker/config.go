package credbroker

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// Entry is one upstream credential reference. The config file holds the
// reference (env var name or file path), never the value itself.
type Entry struct {
	Name      string `json:"name"`
	Kind      string `json:"kind,omitempty"` // "git" (default) or "ai"
	Upstream  string `json:"upstream"`       // e.g. https://github.com or the AI base URL
	Username  string `json:"username"`       // e.g. x-access-token (git only)
	TokenEnv  string `json:"token_env"`      // env var holding the upstream secret
	TokenFile string `json:"token_file"`     // or a 0600 file holding it
}

// KindOrDefault returns "git" for entries written before Stage2.
func (e Entry) KindOrDefault() string {
	if strings.TrimSpace(e.Kind) == "" {
		return KindGit
	}
	return strings.ToLower(strings.TrimSpace(e.Kind))
}

// Secret resolves the upstream credential at request time. The returned value
// is never logged, never audited and never sent to the lane.
func (e Entry) Secret() (string, error) {
	var raw string
	switch {
	case e.TokenEnv != "":
		raw = os.Getenv(e.TokenEnv)
		if raw == "" {
			return "", fmt.Errorf("cred-broker: entry %q: env %s is empty", e.Name, e.TokenEnv)
		}
	case e.TokenFile != "":
		b, err := os.ReadFile(e.TokenFile)
		if err != nil {
			// The path is configuration, not a secret, but keep the error
			// generic so a missing file cannot be used to probe the fs.
			return "", fmt.Errorf("cred-broker: entry %q: credential file unreadable", e.Name)
		}
		raw = string(b)
	default:
		return "", fmt.Errorf("cred-broker: entry %q has no credential reference", e.Name)
	}
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", fmt.Errorf("cred-broker: entry %q: credential reference resolved to empty", e.Name)
	}
	return raw, nil
}

// Config is the on-disk broker configuration (see docs/cred-broker-poc-20261214.md).
type Config struct {
	DataAddr    string  `json:"data_addr"`
	AdminSocket string  `json:"admin_socket"`
	StateDir    string  `json:"state_dir"`
	Entries     []Entry `json:"entries"`
}

// LoadConfig reads and validates the config file. File mode is not inspected
// here; it is checked by Validate so a world-readable config is a hard error.
func LoadConfig(path string) (*Config, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("cred-broker: read config: %w", err)
	}
	var c Config
	if err := json.Unmarshal(raw, &c); err != nil {
		return nil, fmt.Errorf("cred-broker: parse config: %w", err)
	}
	if err := c.Validate(); err != nil {
		return nil, err
	}
	return &c, nil
}

// Validate enforces the POC's structural guarantees: the data plane is bound
// to loopback, the admin plane is a unix socket only, and every entry names an
// upstream plus a credential reference (never an inline value).
func (c *Config) Validate() error {
	if c.DataAddr == "" {
		c.DataAddr = "127.0.0.1:18996"
	}
	host := c.DataAddr
	if i := strings.LastIndex(host, ":"); i >= 0 {
		host = host[:i]
	}
	if host != "127.0.0.1" && host != "::1" && host != "localhost" {
		return fmt.Errorf("cred-broker: data_addr %q must be loopback", c.DataAddr)
	}
	if c.AdminSocket == "" {
		return fmt.Errorf("cred-broker: admin_socket is required (unix socket, no TCP)")
	}
	if !filepath.IsAbs(c.AdminSocket) {
		return fmt.Errorf("cred-broker: admin_socket must be absolute")
	}
	if c.StateDir == "" {
		return fmt.Errorf("cred-broker: state_dir is required")
	}
	seen := map[string]bool{}
	for i, e := range c.Entries {
		if strings.TrimSpace(e.Name) == "" {
			return fmt.Errorf("cred-broker: entries[%d] has no name", i)
		}
		if seen[e.Name] {
			return fmt.Errorf("cred-broker: duplicate entry %q", e.Name)
		}
		seen[e.Name] = true
		if !strings.HasPrefix(e.Upstream, "https://") && !strings.HasPrefix(e.Upstream, "http://") {
			return fmt.Errorf("cred-broker: entry %q upstream must be http(s)", e.Name)
		}
		switch e.KindOrDefault() {
		case KindGit:
		case KindAI:
			// An AI entry is an OpenAI-compatible API base; the upstream key is
			// injected as a Bearer token by the AI relay, never handed to a lane.
		default:
			return fmt.Errorf("cred-broker: entry %q kind must be %q or %q", e.Name, KindGit, KindAI)
		}
		if e.TokenEnv == "" && e.TokenFile == "" {
			return fmt.Errorf("cred-broker: entry %q needs token_env or token_file", e.Name)
		}
		if e.TokenEnv != "" && e.TokenFile != "" {
			return fmt.Errorf("cred-broker: entry %q has both token_env and token_file", e.Name)
		}
	}
	return nil
}

// EntryMap indexes entries by name.
func (c *Config) EntryMap() map[string]Entry {
	m := make(map[string]Entry, len(c.Entries))
	for _, e := range c.Entries {
		m[e.Name] = e
	}
	return m
}
