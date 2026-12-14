package main

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/stickland1101/bridge/internal/client"
	"github.com/stickland1101/bridge/internal/preflight"
	"github.com/stickland1101/bridge/internal/sched"
)

func TestParseCredRefreshConfig(t *testing.T) {
	empty := func(string) string { return "" }
	if parseCredRefreshConfig(empty).Enabled {
		t.Fatal("refresh must default off when credential dispatch is off")
	}
	env := map[string]string{
		envCredDispatch:          "on",
		envCredLaneVersion:       "abc123",
		envCredStagedDir:         "/work/stage-x",
		"BRIDGE_CRED_BRIDGE_URL": "https://example.invalid/bridge",
	}
	cfg := parseCredRefreshConfig(func(k string) string { return env[k] })
	if !cfg.Enabled || cfg.RequiredVersion != "abc123" || cfg.StagedDir != "/work/stage-x" {
		t.Fatalf("dispatch-on config wrong: %+v", cfg)
	}
	env[envCredRefreshDisabled] = "on"
	if parseCredRefreshConfig(func(k string) string { return env[k] }).Enabled {
		t.Fatal("kill switch did not disable refresh")
	}
	delete(env, envCredRefreshDisabled)
	env[envCredRefresh] = "off"
	if parseCredRefreshConfig(func(k string) string { return env[k] }).Enabled {
		t.Fatal("explicit off did not disable refresh")
	}
}

func TestRunLaneRefreshSuccessAndFailClosed(t *testing.T) {
	target := preflight.Target{
		Backend: client.Backend{Name: "colab-b"},
		Lease:   sched.ColabLease{ID: "lease-b"},
		Health:  client.Health{BridgeVersion: "old-serve"},
	}
	cfg := credRefreshConfig{Enabled: true, BridgePath: "/usr/local/bin/bridge", InstallDir: "/usr/local/bin", RequiredVersion: "newver", StagedDir: "/work/gitcred-stage"}
	called := 0
	execOK := func(ctx context.Context, c *client.Client, req client.ExecReq, on func(client.Event)) (int, error) {
		called++
		if len(req.Argv) != 3 || req.Argv[0] != "/bin/sh" || req.Argv[1] != "-c" {
			t.Fatalf("unexpected argv shape: %v", req.Argv)
		}
		for _, v := range req.Env {
			if strings.Contains(v, "cbt_") || strings.Contains(v, "token") {
				t.Fatalf("credential-like value leaked into refresh env")
			}
		}
		out := `{"event":"cred_spawn_audit","result":"ok","disk_version":"newver","required_version":"newver","refresh_action":"updated","shims_installed":2,"shims_ok":true,"staged_scrubbed":1,"staged_clean":true,"gitconfig_ok":true,"update_mode":"atomic_replace_no_restart","serve_restart":"skipped","in_flight_preserved":true}` + "\n"
		on(client.Event{T: "out", D: b64(out)})
		return 0, nil
	}
	rep, err := runLaneRefresh(context.Background(), nil, target, cfg, execOK)
	if err != nil || called != 1 || !rep.ok() || rep.DiskVersion != "newver" || rep.ServeRestart != "skipped" {
		t.Fatalf("success refresh wrong: rep=%+v err=%v", rep, err)
	}
	if !applyRefreshedLaneHealth(&target, rep, "newver") {
		t.Fatal("refreshed health not applied")
	}
	if target.Health.BridgeVersion != "newver" || !target.Health.CredHelper || !target.Health.CredLease || len(target.Health.CredPlane) == 0 {
		t.Fatalf("health not updated: %+v", target.Health)
	}

	// Remote script/CLI failure is fail-closed with the reported class.
	execFail := func(ctx context.Context, c *client.Client, req client.ExecReq, on func(client.Event)) (int, error) {
		on(client.Event{T: "out", D: b64(`{"ok":false,"error_class":"version_stale_no_updater"}` + "\n")})
		return 20, nil
	}
	badTarget := target
	badTarget.Health = client.Health{BridgeVersion: "old-serve"}
	rep2, err2 := runLaneRefresh(context.Background(), nil, badTarget, cfg, execFail)
	if err2 == nil || rep2.ErrorClass != "version_stale_no_updater" || !strings.Contains(err2.Error(), "version_stale_no_updater") {
		t.Fatalf("expected fail-closed error: rep=%+v err=%v", rep2, err2)
	}
	if applyRefreshedLaneHealth(&badTarget, rep2, "newver") {
		t.Fatal("failed refresh must not mark health ready")
	}

	// Transport error also fails closed.
	execErr := func(ctx context.Context, c *client.Client, req client.ExecReq, on func(client.Event)) (int, error) {
		return 0, errors.New("dial refused")
	}
	if _, err := runLaneRefresh(context.Background(), nil, target, cfg, execErr); err == nil {
		t.Fatal("exec transport error must reject")
	}

	// Missing report is rejected, never treated as success.
	execEmpty := func(ctx context.Context, c *client.Client, req client.ExecReq, on func(client.Event)) (int, error) {
		return 0, nil
	}
	if _, err := runLaneRefresh(context.Background(), nil, target, cfg, execEmpty); err == nil {
		t.Fatal("empty report must reject")
	}
}

func b64(s string) string {
	const enc = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
	var b strings.Builder
	for i := 0; i < len(s); i += 3 {
		var n uint32
		rem := len(s) - i
		n = uint32(s[i]) << 16
		if rem > 1 {
			n |= uint32(s[i+1]) << 8
		}
		if rem > 2 {
			n |= uint32(s[i+2])
		}
		b.WriteByte(enc[(n>>18)&63])
		b.WriteByte(enc[(n>>12)&63])
		if rem > 1 {
			b.WriteByte(enc[(n>>6)&63])
		} else {
			b.WriteByte('=')
		}
		if rem > 2 {
			b.WriteByte(enc[n&63])
		} else {
			b.WriteByte('=')
		}
	}
	return b.String()
}
