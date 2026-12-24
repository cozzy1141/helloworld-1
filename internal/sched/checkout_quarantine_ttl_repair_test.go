package sched

import (
	"encoding/json"
	"os"
	"testing"
	"time"
)

// 到期 repair 失败续期：新证据写入、attempts 递增、退避倍增封顶 120m、
// since/cooldown 保留、其它 instance 记录不动。
func TestRenewCheckoutQuarantineWithEvidenceBackoffCap(t *testing.T) {
	now := time.Unix(1_800_000_000, 0)
	st := newCheckoutTestState(t)
	since := now.Add(-2 * time.Hour)
	cooldown := now.Add(10 * time.Minute).Unix()
	raw, err := json.Marshal(colabHealthFile{Version: 1, Backends: map[string]ColabHealth{
		"colab-a": {
			ConsecutiveFailures: 2, CooldownUntil: cooldown, LastError: "dial failed",
			UpdatedAt: since.Unix(), CheckoutQuarantined: true,
			CheckoutPath: "/work/bridge", CheckoutRepo: "/work/bridge",
			CheckoutReason: "旧证据", CheckoutSince: since.Unix(),
			CheckoutUntil:     since.Add(DefaultCheckoutQuarantineTTL).Unix(),
			CheckoutExpiresAt: since.Add(DefaultCheckoutQuarantineTTL).Unix(),
			CheckoutCheckedAt: since.Unix(), CheckoutInstanceID: "inst-1",
			CheckoutKeyVersion: healthKeyVersionCurrent, CheckoutAttempts: 9,
			CheckoutQuarantines: []CheckoutQuarantineRecord{
				{Repo: "/work/bridge", Reason: "旧证据", Since: since.Unix(),
					InstanceID: "inst-1", ExpiresAt: since.Add(DefaultCheckoutQuarantineTTL).Unix(),
					Attempts: 9, CheckedAt: since.Unix()},
				{Repo: "/work/bridge", Reason: "other", Since: since.Unix(),
					InstanceID: "inst-2", ExpiresAt: since.Unix(), Attempts: 3},
			},
		},
	}})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(st.HealthPath, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	st.Reload()
	if err := st.RenewCheckoutQuarantineWithEvidenceFor("colab-a", "inst-1", "/work/bridge", "新证据 缺 .git", now); err != nil {
		t.Fatal(err)
	}
	h := st.Health["colab-a"]
	if h.CheckoutAttempts != 10 || h.CheckoutReason != "新证据 缺 .git" {
		t.Fatalf("top 镜像应同步 attempts/新证据：%+v", h)
	}
	if h.CheckoutSince != since.Unix() || h.CheckoutCheckedAt != now.Unix() {
		t.Fatalf("since 保留、checked_at 更新：%+v", h)
	}
	if want := now.Add(120 * time.Minute).Unix(); h.CheckoutUntil != want {
		t.Fatalf("退避应封顶 120m：got %d want %d", h.CheckoutUntil, want)
	}
	if h.CooldownUntil != cooldown || h.ConsecutiveFailures != 2 || h.LastError != "dial failed" {
		t.Fatalf("续期不得触碰 cooldown/失败账本：%+v", h)
	}
	for _, rec := range h.CheckoutQuarantines {
		switch rec.InstanceID {
		case "inst-1":
			if rec.Attempts != 10 || rec.Reason != "新证据 缺 .git" || rec.CheckedAt != now.Unix() ||
				rec.Since != since.Unix() || rec.ExpiresAt != now.Add(120*time.Minute).Unix() {
				t.Fatalf("inst-1 记录续期错误：%+v", rec)
			}
		case "inst-2":
			if rec.Attempts != 3 || rec.Reason != "other" || rec.ExpiresAt != since.Unix() {
				t.Fatalf("inst-2 记录不得被连带续期：%+v", rec)
			}
		}
	}
	// 退避期内 Active 隔离挡住放置（不重复 repair 的前提）。
	if _, blocked := ActiveCheckoutQuarantine(h, "inst-1", "/work/bridge", now.Add(time.Minute)); !blocked {
		t.Fatalf("退避期内应继续隔离：%+v", h)
	}
}

func TestCheckoutQuarantineRenewBackoffLadder(t *testing.T) {
	cases := map[int]time.Duration{
		0: 15 * time.Minute, 1: 15 * time.Minute, 2: 30 * time.Minute,
		3: 60 * time.Minute, 4: 120 * time.Minute, 99: 120 * time.Minute,
	}
	for attempts, want := range cases {
		if got := checkoutQuarantineRenewBackoff(attempts); got != want {
			t.Fatalf("attempts=%d backoff=%v want %v", attempts, got, want)
		}
	}
}
