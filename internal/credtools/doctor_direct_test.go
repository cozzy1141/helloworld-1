package credtools

import (
	"strings"
	"testing"
)

const doctorDirectBroker = "https://cred.example/v1"

// doctorDirectGitConfig builds a DoctorOptions whose gitconfig answers come
// from cfg verbatim (no host access).
func doctorDirectGitConfig(env map[string]string, cfg map[string][]string) DoctorOptions {
	opts := doctorFor(env, []string{HelperName, LeaseName}, []string{"!cred-git-helper"})
	opts.GitConfig = func(key string) ([]string, error) {
		return cfg[key], nil
	}
	return opts
}

func directDoctorKeys() (prefix, insteadKey, pushKey, hostHelperKey, useHTTPPathKey string) {
	prefix = doctorDirectBroker + BrokerGitEntryPath
	return prefix, "url." + prefix + ".insteadOf", "url." + prefix + ".pushInsteadOf",
		"credential.https://github.com.helper", "credential.https://github.com.useHttpPath"
}

func healthyDirectConfig() map[string][]string {
	_, insteadKey, pushKey, hostHelperKey, useHTTPPathKey := directDoctorKeys()
	return map[string][]string{
		insteadKey:          {gitHubSSHPrefix},
		pushKey:             {gitHubURLPrefix, gitHubSSHPrefix},
		hostHelperKey:       {directHostHelper},
		useHTTPPathKey:      {"true"},
		"credential.helper": {"!cred-git-helper"},
	}
}

func TestDoctorDirectFetchRewriteAccepted(t *testing.T) {
	env := map[string]string{EnvCredURL: doctorDirectBroker, EnvDirectFetch: "on"}
	rep := Doctor(doctorDirectGitConfig(env, healthyDirectConfig()))
	c, found := checkByName(rep, "broker-remote")
	if !found || !c.OK || !rep.Ready {
		t.Fatalf("healthy direct rewrite rejected: found=%v check=%+v ready=%v", found, c, rep.Ready)
	}
	if !strings.Contains(c.Detail, "direct-fetch rewrite present") {
		t.Fatalf("detail does not name the direct form: %q", c.Detail)
	}
}

func TestDoctorDirectFetchLegacyFormStillHealthyWithHint(t *testing.T) {
	_, insteadKey, _, _, _ := directDoctorKeys()
	legacy := map[string][]string{
		insteadKey:          {gitHubURLPrefix, gitHubSSHPrefix},
		"credential.helper": {"!cred-git-helper"},
	}
	for _, tc := range []struct {
		name    string
		direct  string
		wantSub string
	}{
		{"flag-on-migration", "on", "BRIDGE_CRED_DIRECT_FETCH is on but gitconfig is legacy"},
		{"flag-off-migration", "", "legacy broker fetch"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			env := map[string]string{EnvCredURL: doctorDirectBroker}
			if tc.direct != "" {
				env[EnvDirectFetch] = tc.direct
			}
			rep := Doctor(doctorDirectGitConfig(env, legacy))
			c, found := checkByName(rep, "broker-remote")
			if !found || !c.OK || !rep.Ready {
				t.Fatalf("legacy form must stay healthy: found=%v check=%+v ready=%v", found, c, rep.Ready)
			}
			if !strings.Contains(c.Detail, tc.wantSub) {
				t.Fatalf("legacy hint = %q, want %q", c.Detail, tc.wantSub)
			}
		})
	}
}

func TestDoctorDirectFetchBrokenFormsFail(t *testing.T) {
	env := map[string]string{EnvCredURL: doctorDirectBroker, EnvDirectFetch: "on"}
	_, insteadKey, pushKey, hostHelperKey, useHTTPPathKey := directDoctorKeys()
	for _, tc := range []struct {
		name    string
		mutate  func(map[string][]string)
		wantSub string
	}{
		{"no-push", func(c map[string][]string) { delete(c, pushKey) }, "pushInsteadOf missing https://github.com/"},
		{"push-ssh-missing", func(c map[string][]string) { c[pushKey] = []string{gitHubURLPrefix} }, "pushInsteadOf missing git@github.com:"},
		{"no-direct-helper", func(c map[string][]string) { c[hostHelperKey] = []string{"!cred-git-helper"} }, "GitHub helper missing"},
		{"no-use-http-path", func(c map[string][]string) { delete(c, useHTTPPathKey) }, "useHttpPath missing/not true"},
		{"fetch-still-broker", func(c map[string][]string) { c[insteadKey] = []string{gitHubURLPrefix, gitHubSSHPrefix} }, "still rewrites fetch to the broker"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cfg := healthyDirectConfig()
			tc.mutate(cfg)
			rep := Doctor(doctorDirectGitConfig(env, cfg))
			c, found := checkByName(rep, "broker-remote")
			if !found || c.OK || rep.Ready {
				t.Fatalf("broken direct form graded healthy: found=%v check=%+v ready=%v", found, c, rep.Ready)
			}
			if !strings.Contains(c.Detail, tc.wantSub) {
				t.Fatalf("detail = %q, want substring %q", c.Detail, tc.wantSub)
			}
		})
	}
}

func TestDoctorDirectHelperWithoutFlagStillHealthyWithHint(t *testing.T) {
	env := map[string]string{EnvCredURL: doctorDirectBroker}
	rep := Doctor(doctorDirectGitConfig(env, healthyDirectConfig()))
	c, found := checkByName(rep, "broker-remote")
	if !found || !c.OK || !rep.Ready {
		t.Fatalf("direct helper (--direct) works without the flag and must stay healthy: found=%v check=%+v ready=%v", found, c, rep.Ready)
	}
	if !strings.Contains(c.Detail, "BRIDGE_CRED_DIRECT_FETCH is off") {
		t.Fatalf("missing flag-off hint: %q", c.Detail)
	}
}
