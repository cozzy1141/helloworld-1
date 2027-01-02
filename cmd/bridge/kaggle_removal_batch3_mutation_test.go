package main

import (
	"fmt"
	"testing"
)

// mutation: name/kind/provider 三分支各自单独命中都应摘掉。
func TestKaggleRemovalBatch3PolicyBranches(t *testing.T) {
	cases := []struct{ name, kind, provider string }{
		{"kaggle-only-name", "resident", "device"},
		{"leased-kind", "kaggle", "device"},
		{"leased-provider", "leased", "kaggle"},
	}
	for _, tc := range cases {
		dir := t.TempDir()
		ports := hotloadFreePorts(t, 3)
		relayPort := ports[0]
		writeHotloadPolicy(t, dir, "device-a", "token-a-0123456789abcdef0123456789", relayPort, ports[1])
		tokenFile := dir + "/" + tc.name + ".token"
		writeRelayTestToken(t, tokenFile, "token-x-0123456789abcdef0123456789")
		lease := ""
		if tc.kind == "kaggle" || tc.kind == "leased" {
			lease = fmt.Sprintf(`"lease_file":%q,`, tokenFile)
		}
		writeRelayTestPolicy(t, dir, tc.name, fmt.Sprintf(
			`{"version":2,"name":%q,"kind":%q,"provider":%q,"token_file":%q,%s`+
				`"roots":["/work"],"sessions":{"max":2},"listen":{"backend":%d,"relay":%d}}`,
			tc.name, tc.kind, tc.provider, tokenFile, lease, ports[2], relayPort))
		specs := policyBackends(dir, relayPort)
		if len(specs) != 1 || specs[0].Name != "device-a" {
			t.Fatalf("case %+v 应摘掉只剩 device-a: %+v", tc, specs)
		}
	}
}
