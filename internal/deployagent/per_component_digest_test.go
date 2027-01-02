package deployagent

// deployagent per-component digest 红测 (change_kind=deploy, 必需
// 集成/验收/回归, deploy 免 mutation/property 但任务要求慢道
// mutation>=90)。test-writing.md 已读。
// S1 happy dash+relay 异 digest 各 pull/run 各自 image@digest
// S2 boundary 部分同 digest 只部署其余 / 全同 noop 零 pull
// S3 error relay 缺 digest 且 image 无 tag 不借 dash 顶层 digest, 拒绝零 run
// S4 wiring component_specs JSON 真入口解析 digest/previous/resolve
// S5 regression 真行 bug: relay pull relay@<dash digest> manifest unknown 不复发
// S6 behavior receipt 顶层 digest=dash + components_detail 可指认每组件
// S7 lifecycle canary 失败回滚 state 不变, detail 仍记录目标
// S8 presentation noop 中性文案带 dash digest

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

var (
	digestRelay     = "sha256:" + strings.Repeat("d", 64)
	digestRelayPrev = "sha256:" + strings.Repeat("e", 64)
)

type perCompRunner struct {
	calls       [][]string
	exists      map[string]bool
	repoDigests map[string]string
}

func (f *perCompRunner) Run(_ context.Context, name string, args ...string) (string, error) {
	call := append([]string{name}, args...)
	f.calls = append(f.calls, call)
	if len(args) == 0 {
		return "", nil
	}
	switch args[0] {
	case "inspect":
		if !f.exists[args[len(args)-1]] {
			return "", fmt.Errorf("no such container")
		}
	case "image":
		if out, ok := f.repoDigests[args[len(args)-1]]; ok {
			return out, nil
		}
		return "[]", nil
	case "rename":
		delete(f.exists, args[1])
		f.exists[args[2]] = true
	case "rm":
		delete(f.exists, args[len(args)-1])
	case "run":
		for i, a := range args {
			if a == "--name" && i+1 < len(args) {
				f.exists[args[i+1]] = true
			}
		}
	}
	return "ok", nil
}

func (f *perCompRunner) joined() string {
	var lines []string
	for _, c := range f.calls {
		lines = append(lines, strings.Join(c, " "))
	}
	return strings.Join(lines, "\n")
}

func perCompTicket(t *testing.T, raw string) ClaimTicket {
	t.Helper()
	var tk ClaimTicket
	if err := json.Unmarshal([]byte(raw), &tk); err != nil {
		t.Fatal(err)
	}
	return tk
}

func mutateMulti(t *testing.T, fn func(map[string]any)) ClaimTicket {
	t.Helper()
	var m map[string]any
	if err := json.Unmarshal([]byte(multiDigestTicket), &m); err != nil {
		t.Fatal(err)
	}
	fn(m)
	data, _ := json.Marshal(m)
	return perCompTicket(t, string(data))
}

func specMap(m map[string]any, comp string) map[string]any {
	return m["component_specs"].(map[string]any)[comp].(map[string]any)
}

func seedMultiState(t *testing.T, a *Agent, digests map[string]string) {
	t.Helper()
	st := State{Components: map[string]ComponentState{}}
	for comp, d := range digests {
		st.Components[comp] = ComponentState{Digest: d}
	}
	data, _ := json.Marshal(st)
	if err := os.WriteFile(a.StatePath, data, 0o644); err != nil {
		t.Fatal(err)
	}
}

func receiptDetail(t *testing.T, rc Receipt) map[string]map[string]any {
	t.Helper()
	data, err := json.Marshal(rc)
	if err != nil {
		t.Fatal(err)
	}
	var generic map[string]any
	if err := json.Unmarshal(data, &generic); err != nil {
		t.Fatal(err)
	}
	detail, ok := generic["components_detail"].(map[string]any)
	if !ok {
		t.Fatalf("receipt missing components_detail: %s", data)
	}
	out := map[string]map[string]any{}
	for comp, v := range detail {
		m, ok := v.(map[string]any)
		if !ok {
			t.Fatalf("components_detail[%s]=%v", comp, v)
		}
		out[comp] = m
	}
	return out
}

const multiDigestTicket = `{
  "kind":"pipeline_deploy_claim","ticket_id":"deploy-multi-1",
  "trunk":"cozzy1141/helloworld-1@feature-bridge","sha":"` + "cccccccccccccccccccccccccccccccccccccccc" + `",
  "image":"ghcr.io/cozzy1141/helloworld-bridge-control",
  "digest":"` + "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" + `",
  "previous_digest":"` + "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" + `",
  "components":["dash","relay"],
  "dash_env_file":"/home/collin/.config/bridge/dash.env",
  "canary_checks":["healthz","dash","true_row"],
  "component_specs":{
    "dash":{"container":"bridge-dash","image":"ghcr.io/cozzy1141/helloworld-bridge-control",
      "digest":"` + "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" + `",
      "previous_digest":"` + "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" + `"},
    "relay":{"container":"bridge-relay","image":"ghcr.io/cozzy1141/helloworld-bridge-relay",
      "digest":"` + "sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd" + `",
      "previous_digest":"` + "sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee" + `"}
  }
}`

// S1+S5+S6: 异 digest 各拉各的, relay 绝不借 dash digest。
func TestPerComponentDistinctDigests(t *testing.T) {
	r := &perCompRunner{exists: map[string]bool{"bridge-dash": true, "bridge-relay": true}}
	a, _ := newAgent(t, &fakeSource{claims: []ClaimTicket{perCompTicket(t, multiDigestTicket)}}, r, okFetch)
	seedMultiState(t, a, map[string]string{"dash": digestPrev, "relay": digestRelayPrev})
	receipts, err := a.RunOnce(context.Background())
	if err != nil || len(receipts) != 1 || receipts[0].Status != "deployed" {
		t.Fatalf("receipts=%+v err=%v calls=\n%s", receipts, err, r.joined())
	}
	j := r.joined()
	for _, want := range []string{
		"docker pull ghcr.io/cozzy1141/helloworld-bridge-control@" + digestNew,
		"docker pull ghcr.io/cozzy1141/helloworld-bridge-relay@" + digestRelay,
		"ghcr.io/cozzy1141/helloworld-bridge-relay@" + digestRelay,
	} {
		if !strings.Contains(j, want) {
			t.Fatalf("missing %q in:\n%s", want, j)
		}
	}
	if strings.Contains(j, "helloworld-bridge-relay@"+digestNew) {
		t.Fatalf("relay borrowed dash digest (true-row bug):\n%s", j)
	}
	st := readState(t, a)
	if st.Components["dash"].Digest != digestNew || st.Components["relay"].Digest != digestRelay {
		t.Fatalf("state=%+v", st.Components)
	}
	rc := receipts[0]
	if rc.Digest != digestNew || rc.PreviousDigest != digestPrev {
		t.Fatalf("top-level receipt digest=%q prev=%q, want dash", rc.Digest, rc.PreviousDigest)
	}
	detail := receiptDetail(t, rc)
	if detail["dash"]["container"] != "bridge-dash" ||
		detail["relay"]["container"] != "bridge-relay" ||
		detail["dash"]["image"] != "ghcr.io/cozzy1141/helloworld-bridge-control" {
		t.Fatalf("components_detail identity=%v", detail)
	}
	rawReceipt, _ := json.Marshal(rc)
	var generic map[string]any
	if err := json.Unmarshal(rawReceipt, &generic); err != nil {
		t.Fatal(err)
	}
	digests, ok := generic["component_digests"].(map[string]any)
	if !ok || digests["dash"] != digestNew || digests["relay"] != digestRelay {
		t.Fatalf("component_digests=%v", generic["component_digests"])
	}
	if detail["dash"]["digest"] != digestNew || detail["dash"]["previous_digest"] != digestPrev ||
		detail["relay"]["digest"] != digestRelay || detail["relay"]["previous_digest"] != digestRelayPrev ||
		detail["relay"]["image"] != "ghcr.io/cozzy1141/helloworld-bridge-relay" {
		t.Fatalf("components_detail=%v", detail)
	}
	data, _ := os.ReadFile(filepath.Join(a.ReceiptDir, "receipt-deploy-multi-1.json"))
	if !strings.Contains(string(data), `"components_detail"`) ||
		!strings.Contains(string(data), digestRelay) {
		t.Fatalf("persistent receipt missing per-component detail: %s", data)
	}
}

// S4: 两组件都缺 digest, 各 pull 自己 image:tag 解析 RepoDigest。
func TestPerComponentTagResolve(t *testing.T) {
	r := &perCompRunner{
		exists: map[string]bool{"bridge-dash": true, "bridge-relay": true},
		repoDigests: map[string]string{
			"ghcr.io/cozzy1141/helloworld-bridge-control:v9": `["ghcr.io/cozzy1141/helloworld-bridge-control@` + digestNew + `"]`,
			"ghcr.io/cozzy1141/helloworld-bridge-relay:v9":   `["ghcr.io/cozzy1141/helloworld-bridge-relay@` + digestRelay + `"]`,
		},
	}
	tk := mutateMulti(t, func(m map[string]any) {
		m["digest"] = ""
		for _, comp := range []string{"dash", "relay"} {
			spec := specMap(m, comp)
			delete(spec, "digest")
			spec["resolve_digest"] = true
			spec["image"] = spec["image"].(string) + ":v9"
		}
	})
	a, _ := newAgent(t, &fakeSource{claims: []ClaimTicket{tk}}, r, okFetch)
	seedMultiState(t, a, map[string]string{"dash": digestPrev, "relay": digestRelayPrev})
	receipts, err := a.RunOnce(context.Background())
	if err != nil || receipts[0].Status != "deployed" {
		t.Fatalf("receipts=%+v err=%v calls=\n%s", receipts, err, r.joined())
	}
	j := r.joined()
	for _, want := range []string{
		"docker pull ghcr.io/cozzy1141/helloworld-bridge-control:v9",
		"docker pull ghcr.io/cozzy1141/helloworld-bridge-relay:v9",
		"docker pull ghcr.io/cozzy1141/helloworld-bridge-control@" + digestNew,
		"docker pull ghcr.io/cozzy1141/helloworld-bridge-relay@" + digestRelay,
	} {
		if !strings.Contains(j, want) {
			t.Fatalf("missing %q in:\n%s", want, j)
		}
	}
	if strings.Contains(j, "helloworld-bridge-relay@"+digestNew) ||
		strings.Contains(j, "helloworld-bridge-control@"+digestRelay) {
		t.Fatalf("cross-component digest leak:\n%s", j)
	}
	st := readState(t, a)
	if st.Components["dash"].Digest != digestNew || st.Components["relay"].Digest != digestRelay {
		t.Fatalf("state=%+v", st.Components)
	}
	if receipts[0].Digest != digestNew {
		t.Fatalf("receipt top digest=%q want resolved dash", receipts[0].Digest)
	}
	detail := receiptDetail(t, receipts[0])
	if detail["relay"]["digest"] != digestRelay {
		t.Fatalf("detail=%v", detail)
	}
}

// S3+S5: relay 缺 digest 且无 tag: 拒绝, 不借顶层, 零 run。
func TestRelayMissingDigestDoesNotBorrowTop(t *testing.T) {
	tk := mutateMulti(t, func(m map[string]any) { delete(specMap(m, "relay"), "digest") })
	r := &perCompRunner{exists: map[string]bool{"bridge-dash": true, "bridge-relay": true}}
	a, _ := newAgent(t, &fakeSource{claims: []ClaimTicket{tk}}, r, okFetch)
	seedMultiState(t, a, map[string]string{"dash": digestPrev, "relay": digestRelayPrev})
	receipts, _ := a.RunOnce(context.Background())
	if receipts[0].Status != "rejected" || !strings.Contains(receipts[0].Reason, "relay") {
		t.Fatalf("receipt=%+v calls=\n%s", receipts[0], r.joined())
	}
	if strings.Contains(r.joined(), "docker run") ||
		strings.Contains(r.joined(), "helloworld-bridge-relay@"+digestNew) {
		t.Fatalf("rejected ticket must not run/borrow:\n%s", r.joined())
	}
}

// S2+S8: 全同 noop 零 pull; 部分同只部署 relay 且用 relay digest。
func TestPerComponentNoopAndPartial(t *testing.T) {
	r := &perCompRunner{exists: map[string]bool{"bridge-dash": true, "bridge-relay": true}}
	a, _ := newAgent(t, &fakeSource{claims: []ClaimTicket{perCompTicket(t, multiDigestTicket)}}, r, okFetch)
	seedMultiState(t, a, map[string]string{"dash": digestNew, "relay": digestRelay})
	receipts, _ := a.RunOnce(context.Background())
	if receipts[0].Status != "noop" || !receipts[0].Noop {
		t.Fatalf("receipt=%+v", receipts[0])
	}
	if strings.Contains(r.joined(), "docker pull") || strings.Contains(r.joined(), "docker run") {
		t.Fatalf("noop must not pull/run:\n%s", r.joined())
	}
	if !strings.Contains(StatusLine(receipts[0]), digestNew[:19]) {
		t.Fatalf("noop status line=%q", StatusLine(receipts[0]))
	}

	r2 := &perCompRunner{exists: map[string]bool{"bridge-dash": true, "bridge-relay": true}}
	a2, _ := newAgent(t, &fakeSource{claims: []ClaimTicket{perCompTicket(t, multiDigestTicket)}}, r2, okFetch)
	seedMultiState(t, a2, map[string]string{"dash": digestNew, "relay": digestRelayPrev})
	receipts, _ = a2.RunOnce(context.Background())
	if receipts[0].Status != "deployed" {
		t.Fatalf("partial receipt=%+v calls=\n%s", receipts[0], r2.joined())
	}
	j := r2.joined()
	if !strings.Contains(j, "docker pull ghcr.io/cozzy1141/helloworld-bridge-relay@"+digestRelay) ||
		strings.Contains(j, "docker pull ghcr.io/cozzy1141/helloworld-bridge-control@") {
		t.Fatalf("partial deploy must pull relay only:\n%s", j)
	}
}

// S2/S3 boundary: spec digest 非法拒绝; 有效 digest+resolve_digest
// 仍用 pin, 不 pull tag; dash 缺 spec digest 时顶层仅作 dash 缺省。
func TestPerComponentDigestBoundaries(t *testing.T) {
	tk := mutateMulti(t, func(m map[string]any) { specMap(m, "relay")["digest"] = "latest" })
	r := &perCompRunner{exists: map[string]bool{"bridge-dash": true, "bridge-relay": true}}
	a, _ := newAgent(t, &fakeSource{claims: []ClaimTicket{tk}}, r, okFetch)
	seedMultiState(t, a, map[string]string{"dash": digestPrev, "relay": digestRelayPrev})
	receipts, _ := a.RunOnce(context.Background())
	if receipts[0].Status != "rejected" || strings.Contains(r.joined(), "docker run") {
		t.Fatalf("invalid spec digest receipt=%+v calls=\n%s", receipts[0], r.joined())
	}

	tk = mutateMulti(t, func(m map[string]any) {
		spec := specMap(m, "relay")
		spec["resolve_digest"] = true
		spec["image"] = spec["image"].(string) + ":v9"
	})
	r2 := &perCompRunner{exists: map[string]bool{"bridge-dash": true, "bridge-relay": true}}
	a2, _ := newAgent(t, &fakeSource{claims: []ClaimTicket{tk}}, r2, okFetch)
	seedMultiState(t, a2, map[string]string{"dash": digestPrev, "relay": digestRelayPrev})
	receipts, _ = a2.RunOnce(context.Background())
	if receipts[0].Status != "deployed" ||
		strings.Contains(r2.joined(), "helloworld-bridge-relay:v9") ||
		!strings.Contains(r2.joined(), "helloworld-bridge-relay@"+digestRelay) {
		t.Fatalf("pinned digest must win over resolve: %+v\n%s", receipts[0], r2.joined())
	}

	tk = mutateMulti(t, func(m map[string]any) { delete(specMap(m, "dash"), "digest") })
	r3 := &perCompRunner{exists: map[string]bool{"bridge-dash": true, "bridge-relay": true}}
	a3, _ := newAgent(t, &fakeSource{claims: []ClaimTicket{tk}}, r3, okFetch)
	seedMultiState(t, a3, map[string]string{"dash": digestPrev, "relay": digestRelayPrev})
	receipts, _ = a3.RunOnce(context.Background())
	if receipts[0].Status != "deployed" ||
		!strings.Contains(r3.joined(), "helloworld-bridge-control@"+digestNew) ||
		!strings.Contains(r3.joined(), "helloworld-bridge-relay@"+digestRelay) {
		t.Fatalf("dash top-default receipt=%+v\n%s", receipts[0], r3.joined())
	}
}

// S7: canary 失败回滚, state 保持各组件旧 digest, detail 记目标。
func TestPerComponentRollbackKeepsState(t *testing.T) {
	r := &perCompRunner{exists: map[string]bool{"bridge-dash": true, "bridge-relay": true}}
	fetch := func(_ context.Context, url string) (int, string, error) {
		if strings.Contains(url, "healthz") {
			return 500, "boom", nil
		}
		return okFetch(context.Background(), url)
	}
	a, _ := newAgent(t, &fakeSource{claims: []ClaimTicket{perCompTicket(t, multiDigestTicket)}}, r, fetch)
	seedMultiState(t, a, map[string]string{"dash": digestPrev, "relay": digestRelayPrev})
	receipts, _ := a.RunOnce(context.Background())
	if receipts[0].Status != "rolled_back" {
		t.Fatalf("receipt=%+v calls=\n%s", receipts[0], r.joined())
	}
	st := readState(t, a)
	if st.Components["dash"].Digest != digestPrev || st.Components["relay"].Digest != digestRelayPrev {
		t.Fatalf("state after rollback=%+v", st.Components)
	}
	detail := receiptDetail(t, receipts[0])
	if detail["relay"]["digest"] != digestRelay {
		t.Fatalf("detail=%v", detail)
	}
}

// S5 regression: legacy no-specs ticket dash+relay sharing the
// ticket image still deploys both at the ticket digest (same
// image, so the digest belongs to both); only a component with
// its own different image must not borrow it.
func TestLegacySharedImageTicketStillDeploys(t *testing.T) {
	r := &perCompRunner{exists: map[string]bool{"bridge-dash": true, "bridge-relay": true}}
	a, _ := newAgent(t, &fakeSource{claims: []ClaimTicket{ticket("dash", "relay")}}, r, okFetch)
	seedMultiState(t, a, map[string]string{"dash": digestPrev, "relay": digestPrev})
	receipts, err := a.RunOnce(context.Background())
	if err != nil || receipts[0].Status != "deployed" {
		t.Fatalf("receipts=%+v err=%v calls=\n%s", receipts, err, r.joined())
	}
	detail := receiptDetail(t, receipts[0])
	if detail["dash"]["digest"] != digestNew || detail["relay"]["digest"] != digestNew {
		t.Fatalf("detail=%v", detail)
	}
	st := readState(t, a)
	if st.Components["relay"].Digest != digestNew {
		t.Fatalf("state=%+v", st.Components)
	}
}

// S2 boundary: relay-only ticket mirrors relay at top level;
// invalid per-component previous_digest is rejected, zero run.
func TestRelayOnlyPrimaryAndInvalidPrevious(t *testing.T) {
	tk := mutateMulti(t, func(m map[string]any) {
		m["components"] = []any{"relay"}
	})
	r := &perCompRunner{exists: map[string]bool{"bridge-relay": true}}
	a, _ := newAgent(t, &fakeSource{claims: []ClaimTicket{tk}}, r, okFetch)
	seedMultiState(t, a, map[string]string{"relay": digestRelayPrev})
	receipts, _ := a.RunOnce(context.Background())
	if receipts[0].Status != "deployed" || receipts[0].Digest != digestRelay ||
		receipts[0].PreviousDigest != digestRelayPrev {
		t.Fatalf("relay-only receipt=%+v calls=\n%s", receipts[0], r.joined())
	}

	tk = mutateMulti(t, func(m map[string]any) {
		specMap(m, "relay")["previous_digest"] = "latest"
	})
	r2 := &perCompRunner{exists: map[string]bool{"bridge-dash": true, "bridge-relay": true}}
	a2, _ := newAgent(t, &fakeSource{claims: []ClaimTicket{tk}}, r2, okFetch)
	seedMultiState(t, a2, map[string]string{"dash": digestPrev, "relay": digestRelayPrev})
	receipts, _ = a2.RunOnce(context.Background())
	if receipts[0].Status != "rejected" || strings.Contains(r2.joined(), "docker run") ||
		!strings.Contains(receipts[0].Reason, "relay") {
		t.Fatalf("invalid previous receipt=%+v calls=\n%s", receipts[0], r2.joined())
	}
}
