package main

import (
	"fmt"
	"testing"
)

// kaggle-removal batch3 S3/S4: 策略目录残留 kaggle 策略不进 relay 后端表。
func TestKaggleRemovalBatch3PolicyBackendsDropRemoved(t *testing.T) {
	dir := t.TempDir()
	ports := hotloadFreePorts(t, 3)
	relayPort := ports[0]
	writeHotloadPolicy(t, dir, "device-a", "token-a-0123456789abcdef0123456789", relayPort, ports[1])
	// 历史 kaggle 策略：kind/provider 均为已移除源，名字带前缀。
	tokenFile := dir + "/kaggle-balsercamps.token"
	writeRelayTestToken(t, tokenFile, "token-k-0123456789abcdef0123456789")
	writeRelayTestPolicy(t, dir, "kaggle-balsercamps", fmt.Sprintf(
		`{"version":2,"name":"kaggle-balsercamps","kind":"kaggle","provider":"kaggle","token_file":%q,"lease_file":%q,`+
			`"roots":["/work"],"sessions":{"max":2},"listen":{"backend":%d,"relay":%d}}`,
		tokenFile, tokenFile, ports[2], relayPort))
	specs := policyBackends(dir, relayPort)
	if len(specs) != 1 || specs[0].Name != "device-a" {
		t.Fatalf("kaggle 策略应摘掉，只剩 device-a: %+v", specs)
	}
}
