package deployagent

// pipeline-deploy-agent 红测 (change_kind=deploy, 必需 集成/验收/回归,
// 免 mutation/property). 场景映射 task-table S1-S8:
// S1 happy 部署+canary三验+pipeline_deploy_ok 持久回执
// S2 boundary 同digest noop 幂等 / 非法digest 拒 / 部分同digest
// S3 error canary 任一失败自动回滚 bak + pipeline_rollback
// S4 wiring FileClaimSource 真入口全链 + BrokerClaimSource 未接线显式错
// S5 regression dash 必带 --env-file / digest-pin 拒 latest / 旧 bak 先清
// S6 behavior StatusLine 可指认 digest+canary 徽标文案
// S7 lifecycle 停用不消费 claim 只排队 / mcp+未知组件显式 unsupported
// S8 presentation 无 claim 中性空态禁 Error / noop 中性文案

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

var (
	digestNew  = "sha256:" + strings.Repeat("a", 64)
	digestPrev = "sha256:" + strings.Repeat("b", 64)
)

type fakeRunner struct {
	calls  [][]string
	exists map[string]bool
	failOn string
}

func (f *fakeRunner) Run(_ context.Context, name string, args ...string) (string, error) {
	call := append([]string{name}, args...)
	f.calls = append(f.calls, call)
	joined := strings.Join(call, " ")
	if f.failOn != "" && strings.Contains(joined, f.failOn) {
		return "", fmt.Errorf("injected failure: %s", joined)
	}
	if len(args) == 0 {
		return "", nil
	}
	switch args[0] {
	case "inspect":
		if !f.exists[args[len(args)-1]] {
			return "", fmt.Errorf("no such container")
		}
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

func (f *fakeRunner) joined() string {
	var lines []string
	for _, c := range f.calls {
		lines = append(lines, strings.Join(c, " "))
	}
	return strings.Join(lines, "\n")
}

type fakeSource struct {
	claims []ClaimTicket
	acked  []string
}

func (s *fakeSource) Claims(context.Context) ([]ClaimTicket, error) { return s.claims, nil }
func (s *fakeSource) Ack(_ context.Context, t ClaimTicket) error {
	s.acked = append(s.acked, t.TicketID)
	return nil
}

func ticket(components ...string) ClaimTicket {
	return ClaimTicket{
		Kind: "pipeline_deploy_claim", TicketID: "ticket-1",
		Channel: "broker/v1/data", RowID: "pipeline-deploy-agent",
		Trunk: "cozzy1141/helloworld-1@feature-bridge", Repo: "cozzy1141/helloworld-1",
		Branch: "feature-bridge", SHA: strings.Repeat("c", 40),
		Image: "ghcr.io/cozzy1141/helloworld-bridge-control",
		Digest: digestNew, PreviousDigest: digestPrev,
		Components: components, DashEnvFile: "/home/collin/.config/bridge/dash.env",
		CanaryChecks: []string{"healthz", "dash", "true_row"},
	}
}

func okFetch(_ context.Context, url string) (int, string, error) {
	if strings.Contains(url, "healthz") {
		return 200, `{"ok":true}`, nil
	}
	return 200, "<title>bridge dash</title> GitHub Actions", nil
}

func newAgent(t *testing.T, src ClaimSource, r Runner, fetch Fetcher) (*Agent, *[]string) {
	t.Helper()
	dir := t.TempDir()
	logs := &[]string{}
	a := &Agent{
		Source: src, Runner: r,
		ReceiptDir: filepath.Join(dir, "receipts"),
		StatePath:  filepath.Join(dir, "state.json"),
		HealthzURL: "http://127.0.0.1:8767/healthz",
		DashURL:    "http://127.0.0.1:8767/",
		DashNeedle: "bridge dash",
		Fetch:      fetch, CanaryAttempts: 1,
		Sleep: func(time.Duration) {},
		Now:   func() time.Time { return time.Unix(1767225600, 0).UTC() },
		Logf: func(format string, args ...any) {
			*logs = append(*logs, fmt.Sprintf(format, args...))
		},
	}
	return a, logs
}

func seedState(t *testing.T, a *Agent, comp, digest string) {
	t.Helper()
	st := State{Components: map[string]ComponentState{comp: {Digest: digest}}}
	data, _ := json.Marshal(st)
	if err := os.WriteFile(a.StatePath, data, 0o644); err != nil {
		t.Fatal(err)
	}
}

func readState(t *testing.T, a *Agent) State {
	t.Helper()
	data, err := os.ReadFile(a.StatePath)
	if err != nil {
		t.Fatal(err)
	}
	var st State
	if err := json.Unmarshal(data, &st); err != nil {
		t.Fatal(err)
	}
	return st
}

// S1+S5: happy 部署, pull/run digest-pin, dash 带 --env-file, bak 保留,
// canary 三验过, pipeline_deploy_ok 落持久回执面, state 更新, claim ack。
func TestDeployHappyDash(t *testing.T) {
	r := &fakeRunner{exists: map[string]bool{"bridge-dash": true}}
	src := &fakeSource{claims: []ClaimTicket{ticket("dash")}}
	a, _ := newAgent(t, src, r, okFetch)
	seedState(t, a, "dash", digestPrev)
	receipts, err := a.RunOnce(context.Background())
	if err != nil || len(receipts) != 1 {
		t.Fatalf("receipts=%v err=%v", receipts, err)
	}
	rc := receipts[0]
	if rc.Event != EventDeployOK || rc.Status != "deployed" || rc.Noop {
		t.Fatalf("receipt=%+v", rc)
	}
	if !rc.Canary["healthz"] || !rc.Canary["dash"] || !rc.Canary["true_row"] {
		t.Fatalf("canary=%v", rc.Canary)
	}
	j := r.joined()
	for _, want := range []string{
		"docker pull ghcr.io/cozzy1141/helloworld-bridge-control@" + digestNew,
		"docker rename bridge-dash bridge-dash-bak",
		"docker run -d --name bridge-dash --restart unless-stopped " +
			"--env-file /home/collin/.config/bridge/dash.env " +
			"--env-file /home/collin/.config/bridge/account-node.env " +
			"ghcr.io/cozzy1141/helloworld-bridge-control@" + digestNew,
	} {
		if !strings.Contains(j, want) {
			t.Fatalf("missing call %q in:\n%s", want, j)
		}
	}
	if strings.Contains(j, ":latest") {
		t.Fatalf("latest leaked:\n%s", j)
	}
	if got := readState(t, a).Components["dash"].Digest; got != digestNew {
		t.Fatalf("state digest=%s", got)
	}
	files, _ := filepath.Glob(filepath.Join(a.ReceiptDir, "receipt-*.json"))
	if len(files) != 1 {
		t.Fatalf("receipt files=%v", files)
	}
	logData, err := os.ReadFile(filepath.Join(a.ReceiptDir, "receipts.jsonl"))
	if err != nil || !strings.Contains(string(logData), "pipeline_deploy_ok") {
		t.Fatalf("receipts.jsonl=%q err=%v", logData, err)
	}
	if len(src.acked) != 1 {
		t.Fatalf("acked=%v", src.acked)
	}
}

// S2: 同 digest noop 不重启, 幂等回执仍带 pipeline_deploy_ok + noop 标注。
func TestSameDigestNoop(t *testing.T) {
	r := &fakeRunner{exists: map[string]bool{"bridge-dash": true}}
	src := &fakeSource{claims: []ClaimTicket{ticket("dash")}}
	a, _ := newAgent(t, src, r, okFetch)
	seedState(t, a, "dash", digestNew)
	receipts, err := a.RunOnce(context.Background())
	if err != nil || len(receipts) != 1 {
		t.Fatalf("receipts=%v err=%v", receipts, err)
	}
	if !receipts[0].Noop || receipts[0].Status != "noop" ||
		receipts[0].Event != EventDeployOK {
		t.Fatalf("receipt=%+v", receipts[0])
	}
	if len(r.calls) != 0 {
		t.Fatalf("noop must not touch docker:\n%s", r.joined())
	}
	if line := StatusLine(receipts[0]); strings.Contains(line, "Error") ||
		!strings.Contains(line, "无变化") {
		t.Fatalf("S8 noop status line=%q", line)
	}
}

// S2 boundary: 部分组件已同 digest 只部署其余组件。
func TestPartialNoopDeploysRest(t *testing.T) {
	r := &fakeRunner{exists: map[string]bool{"bridge-dash": true, "bridge-relay": true}}
	src := &fakeSource{claims: []ClaimTicket{ticket("dash", "relay")}}
	a, _ := newAgent(t, src, r, okFetch)
	st := State{Components: map[string]ComponentState{
		"dash": {Digest: digestNew}, "relay": {Digest: digestPrev}}}
	data, _ := json.Marshal(st)
	_ = os.WriteFile(a.StatePath, data, 0o644)
	receipts, err := a.RunOnce(context.Background())
	if err != nil || receipts[0].Status != "deployed" {
		t.Fatalf("receipts=%v err=%v", receipts, err)
	}
	j := r.joined()
	if strings.Contains(j, "--name bridge-dash") ||
		!strings.Contains(j, "--name bridge-relay") {
		t.Fatalf("calls:\n%s", j)
	}
	if strings.Contains(j, "--env-file") {
		t.Fatalf("relay must not get dash env-file:\n%s", j)
	}
}

// S2/S5: 非法 digest (latest/tag/短) 拒绝, 零 docker 副作用。
func TestInvalidDigestRejected(t *testing.T) {
	for _, bad := range []string{"latest", "v1.2.3", "sha256:abc",
		"sha256:" + strings.Repeat("A", 64), ""} {
		if err := ValidateDigest(bad); err == nil {
			t.Fatalf("ValidateDigest(%q) accepted", bad)
		}
		r := &fakeRunner{exists: map[string]bool{}}
		tk := ticket("dash")
		tk.Digest = bad
		a, _ := newAgent(t, &fakeSource{claims: []ClaimTicket{tk}}, r, okFetch)
		receipts, err := a.RunOnce(context.Background())
		if err != nil || receipts[0].Status != "rejected" || len(r.calls) != 0 {
			t.Fatalf("digest %q receipts=%v err=%v calls=%s",
				bad, receipts, err, r.joined())
		}
	}
	if err := ValidateDigest(digestNew); err != nil {
		t.Fatal(err)
	}
}

// S3: canary 任一失败 -> 停新容器, bak 改回原名启动, pipeline_rollback,
// state 保持 previous digest。
func TestCanaryFailRollsBack(t *testing.T) {
	for name, fetch := range map[string]Fetcher{
		"healthz": func(_ context.Context, url string) (int, string, error) {
			if strings.Contains(url, "healthz") {
				return 500, "boom", nil
			}
			return okFetch(context.Background(), url)
		},
		"dash": func(_ context.Context, url string) (int, string, error) {
			if strings.Contains(url, "healthz") {
				return 200, "ok", nil
			}
			return 200, "totally different page", nil
		},
	} {
		t.Run(name, func(t *testing.T) {
			r := &fakeRunner{exists: map[string]bool{"bridge-dash": true}}
			a, _ := newAgent(t, &fakeSource{claims: []ClaimTicket{ticket("dash")}}, r, fetch)
			seedState(t, a, "dash", digestPrev)
			receipts, err := a.RunOnce(context.Background())
			if err != nil || len(receipts) != 1 {
				t.Fatalf("receipts=%v err=%v", receipts, err)
			}
			rc := receipts[0]
			if rc.Event != EventRollback || rc.Status != "rolled_back" {
				t.Fatalf("receipt=%+v", rc)
			}
			j := r.joined()
			for _, want := range []string{
				"docker stop bridge-dash", "docker rm bridge-dash",
				"docker rename bridge-dash-bak bridge-dash",
				"docker start bridge-dash",
			} {
				if !strings.Contains(j, want) {
					t.Fatalf("missing %q in:\n%s", want, j)
				}
			}
			if got := readState(t, a).Components["dash"].Digest; got != digestPrev {
				t.Fatalf("state must stay previous, got %s", got)
			}
			logData, _ := os.ReadFile(filepath.Join(a.ReceiptDir, "receipts.jsonl"))
			if !strings.Contains(string(logData), "pipeline_rollback") {
				t.Fatalf("receipts.jsonl=%q", logData)
			}
		})
	}
}

// S3 boundary: 无旧容器时回滚只停删新容器, 不 rename 不存在 bak。
func TestRollbackWithoutBak(t *testing.T) {
	r := &fakeRunner{exists: map[string]bool{}}
	fetch := func(context.Context, string) (int, string, error) { return 500, "", nil }
	a, _ := newAgent(t, &fakeSource{claims: []ClaimTicket{ticket("dash")}}, r, fetch)
	receipts, _ := a.RunOnce(context.Background())
	if receipts[0].Event != EventRollback {
		t.Fatalf("receipt=%+v", receipts[0])
	}
	if strings.Contains(r.joined(), "rename bridge-dash-bak") {
		t.Fatalf("calls:\n%s", r.joined())
	}
}

// S5 regression: 已存在旧 bak 先停删, 再 rename 当前容器为 bak。
func TestOldBakReplaced(t *testing.T) {
	r := &fakeRunner{exists: map[string]bool{
		"bridge-dash": true, "bridge-dash-bak": true}}
	a, _ := newAgent(t, &fakeSource{claims: []ClaimTicket{ticket("dash")}}, r, okFetch)
	seedState(t, a, "dash", digestPrev)
	if _, err := a.RunOnce(context.Background()); err != nil {
		t.Fatal(err)
	}
	j := r.joined()
	stopBak := strings.Index(j, "docker stop bridge-dash-bak")
	rmBak := strings.Index(j, "docker rm bridge-dash-bak")
	rename := strings.Index(j, "docker rename bridge-dash bridge-dash-bak")
	if stopBak < 0 || rmBak < stopBak || rename < rmBak {
		t.Fatalf("bak order wrong:\n%s", j)
	}
}

// S7: mcp 纯请求显式 unsupported 不假部署; 混合件支持件照常 + 标注;
// 未知组件同样 unsupported; 空组件不部署。
func TestUnsupportedComponents(t *testing.T) {
	r := &fakeRunner{exists: map[string]bool{}}
	a, _ := newAgent(t, &fakeSource{claims: []ClaimTicket{ticket("mcp")}}, r, okFetch)
	receipts, _ := a.RunOnce(context.Background())
	if receipts[0].Status != "unsupported" || len(r.calls) != 0 ||
		len(receipts[0].UnsupportedComponents) != 1 {
		t.Fatalf("mcp-only receipt=%+v calls=%s", receipts[0], r.joined())
	}

	r2 := &fakeRunner{exists: map[string]bool{"bridge-dash": true}}
	a2, _ := newAgent(t, &fakeSource{claims: []ClaimTicket{ticket("dash", "mcp", "nope")}}, r2, okFetch)
	seedState(t, a2, "dash", digestPrev)
	receipts, _ = a2.RunOnce(context.Background())
	if receipts[0].Status != "deployed" ||
		strings.Join(receipts[0].UnsupportedComponents, ",") != "mcp,nope" {
		t.Fatalf("mixed receipt=%+v", receipts[0])
	}

	r3 := &fakeRunner{exists: map[string]bool{}}
	a3, _ := newAgent(t, &fakeSource{claims: []ClaimTicket{ticket()}}, r3, okFetch)
	receipts, _ = a3.RunOnce(context.Background())
	if receipts[0].Status != "unsupported" || len(r3.calls) != 0 {
		t.Fatalf("empty receipt=%+v", receipts[0])
	}
}

// S7 lifecycle: 停用时不消费 claim, 只排队日志, 无回执无 ack; 恢复后消费。
func TestDisabledQueuesClaim(t *testing.T) {
	src := &fakeSource{claims: []ClaimTicket{ticket("dash")}}
	r := &fakeRunner{exists: map[string]bool{"bridge-dash": true}}
	a, logs := newAgent(t, src, r, okFetch)
	a.Disabled = true
	receipts, err := a.RunOnce(context.Background())
	if err != nil || len(receipts) != 0 || len(src.acked) != 0 || len(r.calls) != 0 {
		t.Fatalf("disabled receipts=%v acked=%v err=%v", receipts, src.acked, err)
	}
	if !strings.Contains(strings.Join(*logs, "\n"), "排队") {
		t.Fatalf("logs=%v", *logs)
	}
	a.Disabled = false
	seedState(t, a, "dash", digestPrev)
	receipts, err = a.RunOnce(context.Background())
	if err != nil || len(receipts) != 1 || receipts[0].Status != "deployed" {
		t.Fatalf("resumed receipts=%v err=%v", receipts, err)
	}
}

// S7: 停用开关文件存在即停用。
func TestDisableFile(t *testing.T) {
	src := &fakeSource{claims: []ClaimTicket{ticket("dash")}}
	a, _ := newAgent(t, src, &fakeRunner{exists: map[string]bool{}}, okFetch)
	a.DisableFile = filepath.Join(t.TempDir(), "disabled")
	if err := os.WriteFile(a.DisableFile, []byte("1"), 0o644); err != nil {
		t.Fatal(err)
	}
	receipts, _ := a.RunOnce(context.Background())
	if len(receipts) != 0 || len(src.acked) != 0 {
		t.Fatalf("receipts=%v acked=%v", receipts, src.acked)
	}
}

// S8: 无 claim 中性空态, 日志无 Error, 无回执。
func TestNoClaimIdleNeutral(t *testing.T) {
	a, logs := newAgent(t, &fakeSource{}, &fakeRunner{exists: map[string]bool{}}, okFetch)
	receipts, err := a.RunOnce(context.Background())
	if err != nil || len(receipts) != 0 {
		t.Fatalf("receipts=%v err=%v", receipts, err)
	}
	joined := strings.Join(*logs, "\n")
	if strings.Contains(joined, "Error") || !strings.Contains(joined, "no claim") {
		t.Fatalf("logs=%q", joined)
	}
}

// S4 wiring: FileClaimSource 读目录 JSON 票 -> 部署 -> ack 改名 .done;
// BrokerClaimSource 未接线显式错误不假成功。
func TestFileClaimSourceWiring(t *testing.T) {
	dir := t.TempDir()
	claimDir := filepath.Join(dir, "claims")
	if err := os.MkdirAll(claimDir, 0o755); err != nil {
		t.Fatal(err)
	}
	data, _ := json.Marshal(ticket("dash"))
	claimPath := filepath.Join(claimDir, "claim-1.json")
	if err := os.WriteFile(claimPath, data, 0o644); err != nil {
		t.Fatal(err)
	}
	r := &fakeRunner{exists: map[string]bool{"bridge-dash": true}}
	a, _ := newAgent(t, &FileClaimSource{Dir: claimDir}, r, okFetch)
	seedState(t, a, "dash", digestPrev)
	receipts, err := a.RunOnce(context.Background())
	if err != nil || len(receipts) != 1 || receipts[0].Event != EventDeployOK {
		t.Fatalf("receipts=%v err=%v", receipts, err)
	}
	if _, err := os.Stat(claimPath + ".done"); err != nil {
		t.Fatalf("claim not acked to .done: %v", err)
	}
	if _, err := (&BrokerClaimSource{}).Claims(context.Background()); !errors.Is(err, ErrBrokerNotWired) {
		t.Fatalf("broker err=%v", err)
	}
}

// S4: 畸形 claim JSON 显式报错带文件名, 不静默吞。
func TestMalformedClaimFile(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "bad.json"), []byte("{"), 0o644); err != nil {
		t.Fatal(err)
	}
	_, err := (&FileClaimSource{Dir: dir}).Claims(context.Background())
	if err == nil || !strings.Contains(err.Error(), "bad.json") {
		t.Fatalf("err=%v", err)
	}
	// 目录不存在 = 无 claim 空态, 不是错误 (S8)。
	claims, err := (&FileClaimSource{Dir: filepath.Join(dir, "nope")}).Claims(context.Background())
	if err != nil || len(claims) != 0 {
		t.Fatalf("claims=%v err=%v", claims, err)
	}
}

// pull 失败: 不 rename 不 run, state 不变, failed 回执。
func TestPullFailureNoSideEffects(t *testing.T) {
	r := &fakeRunner{exists: map[string]bool{"bridge-dash": true}, failOn: "docker pull"}
	a, _ := newAgent(t, &fakeSource{claims: []ClaimTicket{ticket("dash")}}, r, okFetch)
	seedState(t, a, "dash", digestPrev)
	receipts, _ := a.RunOnce(context.Background())
	if receipts[0].Status != "failed" {
		t.Fatalf("receipt=%+v", receipts[0])
	}
	j := r.joined()
	if strings.Contains(j, "rename") || strings.Contains(j, "docker run") {
		t.Fatalf("calls:\n%s", j)
	}
	if got := readState(t, a).Components["dash"].Digest; got != digestPrev {
		t.Fatalf("state=%s", got)
	}
}

// docker run 失败: 回滚 bak。
func TestRunFailureRollsBack(t *testing.T) {
	r := &fakeRunner{exists: map[string]bool{"bridge-dash": true}, failOn: "docker run"}
	a, _ := newAgent(t, &fakeSource{claims: []ClaimTicket{ticket("dash")}}, r, okFetch)
	seedState(t, a, "dash", digestPrev)
	receipts, _ := a.RunOnce(context.Background())
	if receipts[0].Event != EventRollback {
		t.Fatalf("receipt=%+v calls:\n%s", receipts[0], r.joined())
	}
	if !strings.Contains(r.joined(), "docker rename bridge-dash-bak bridge-dash") {
		t.Fatalf("calls:\n%s", r.joined())
	}
}

// canary 重试: healthz 前两次失败第三次过 -> 部署成功。
func TestCanaryRetry(t *testing.T) {
	n := 0
	fetch := func(_ context.Context, url string) (int, string, error) {
		if strings.Contains(url, "healthz") {
			n++
			if n < 3 {
				return 503, "", nil
			}
			return 200, "ok", nil
		}
		return okFetch(context.Background(), url)
	}
	r := &fakeRunner{exists: map[string]bool{"bridge-dash": true}}
	a, _ := newAgent(t, &fakeSource{claims: []ClaimTicket{ticket("dash")}}, r, fetch)
	a.CanaryAttempts = 5
	seedState(t, a, "dash", digestPrev)
	receipts, _ := a.RunOnce(context.Background())
	if receipts[0].Status != "deployed" || n != 3 {
		t.Fatalf("receipt=%+v healthz calls=%d", receipts[0], n)
	}
}

// 未知 canary 检查名 fail-closed -> 回滚, 不假绿。
func TestUnknownCanaryCheckFailsClosed(t *testing.T) {
	tk := ticket("dash")
	tk.CanaryChecks = []string{"healthz", "bogus"}
	r := &fakeRunner{exists: map[string]bool{"bridge-dash": true}}
	a, _ := newAgent(t, &fakeSource{claims: []ClaimTicket{tk}}, r, okFetch)
	seedState(t, a, "dash", digestPrev)
	receipts, _ := a.RunOnce(context.Background())
	if receipts[0].Event != EventRollback || receipts[0].Canary["bogus"] {
		t.Fatalf("receipt=%+v", receipts[0])
	}
}

// component_specs 覆盖容器名/命令 (scratch 回滚票安全构造面)。
func TestComponentSpecOverride(t *testing.T) {
	tk := ticket("dash")
	tk.ComponentSpecs = map[string]ComponentSpec{
		"dash": {Container: "pipeline-scratch-dash", Command: []string{"sleep", "60"}},
	}
	r := &fakeRunner{exists: map[string]bool{}}
	a, _ := newAgent(t, &fakeSource{claims: []ClaimTicket{tk}}, r, okFetch)
	receipts, _ := a.RunOnce(context.Background())
	if receipts[0].Status != "deployed" {
		t.Fatalf("receipt=%+v", receipts[0])
	}
	j := r.joined()
	if !strings.Contains(j, "--name pipeline-scratch-dash") ||
		!strings.HasSuffix(strings.TrimSpace(j), "sleep 60") {
		t.Fatalf("calls:\n%s", j)
	}
}

// S6 behavior: StatusLine 含可指认 digest 短码 + canary 徽标; 回滚行带原因。
func TestStatusLineBehavior(t *testing.T) {
	ok := StatusLine(Receipt{Event: EventDeployOK, Status: "deployed",
		Trunk: "cozzy1141/helloworld-1@feature-bridge", Digest: digestNew,
		Canary: map[string]bool{"healthz": true, "dash": true, "true_row": true}})
	for _, want := range []string{"pipeline_deploy_ok", digestNew[:19], "canary"} {
		if !strings.Contains(ok, want) {
			t.Fatalf("status line %q missing %q", ok, want)
		}
	}
	rb := StatusLine(Receipt{Event: EventRollback, Status: "rolled_back",
		Digest: digestNew, PreviousDigest: digestPrev, Reason: "canary healthz failed"})
	if !strings.Contains(rb, "pipeline_rollback") ||
		!strings.Contains(rb, "canary healthz failed") {
		t.Fatalf("rollback line=%q", rb)
	}
}

// S4 wiring: ConfigFromEnv 默认值 + 覆盖; NewAgent 按 source kind 接线。
func TestConfigFromEnv(t *testing.T) {
	env := map[string]string{}
	cfg := ConfigFromEnv(func(k string) string { return env[k] })
	if cfg.SourceKind != "file" || cfg.ClaimDir == "" || cfg.ReceiptDir == "" ||
		cfg.StatePath == "" || cfg.HealthzURL == "" || cfg.DashURL == "" {
		t.Fatalf("defaults=%+v", cfg)
	}
	if _, ok := cfg.NewAgent().Source.(*FileClaimSource); !ok {
		t.Fatalf("file source not wired: %T", cfg.NewAgent().Source)
	}
	env["DEPLOY_AGENT_SOURCE"] = "broker"
	env["DEPLOY_AGENT_DISABLED"] = "1"
	env["DEPLOY_AGENT_CLAIM_DIR"] = "/tmp/claims-x"
	cfg = ConfigFromEnv(func(k string) string { return env[k] })
	if cfg.ClaimDir != "/tmp/claims-x" || !cfg.Disabled {
		t.Fatalf("overrides=%+v", cfg)
	}
	if _, ok := cfg.NewAgent().Source.(*BrokerClaimSource); !ok {
		t.Fatalf("broker source not wired: %T", cfg.NewAgent().Source)
	}
}

// 真 Runner / 真 HTTP fetcher 冒烟 (集成)。
func TestExecRunnerAndHTTPFetcher(t *testing.T) {
	if _, err := (ExecRunner{}).Run(context.Background(), "true"); err != nil {
		t.Fatal(err)
	}
	if _, err := (ExecRunner{}).Run(context.Background(), "false"); err == nil {
		t.Fatal("false must error")
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(200)
		_, _ = w.Write([]byte("bridge dash"))
	}))
	defer srv.Close()
	status, body, err := HTTPFetcher(context.Background(), srv.URL)
	if err != nil || status != 200 || !strings.Contains(body, "bridge dash") {
		t.Fatalf("status=%d body=%q err=%v", status, body, err)
	}
}
