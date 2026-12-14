package enroll

import (
	"os"
	"strings"
	"testing"
	"time"
)

func TestStoreHashOnlySingleUseAndRejections(t *testing.T) {
	dir := t.TempDir()
	path := dir + "/codes.json"
	st, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Unix(1_800_000_000, 0)
	st.SetNow(func() time.Time { return now })
	plain, rec, err := st.Create(Params{Name: "edge-01", Provider: "edge", Profile: ProfileDocker}, 10*time.Minute, "admin")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(plain, "brg1_") || rec.Hash == "" || rec.Hash == plain {
		t.Fatalf("码/哈希不符合预期: %q %+v", plain, rec)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(raw), plain) {
		t.Fatal("磁盘文件不得包含明文注册码")
	}
	if mode, _ := FileMode(path); mode != 0o600 {
		t.Fatalf("注册码文件权限 = %o，期望 600", mode)
	}
	got, err := st.Claim(plain, "1.2.3.4")
	if err != nil || got.Name != "edge-01" {
		t.Fatalf("首次兑换应成功: %+v %v", got, err)
	}
	if _, err := st.Claim(plain, "1.2.3.4"); err != ErrUsed {
		t.Fatalf("二次兑换应返回 ErrUsed，得到 %v", err)
	}
	if len(st.List()) != 1 || st.List()[0].Hash != "" {
		t.Fatalf("List 必须脱敏: %+v", st.List())
	}

	// 过期 / 撤销 / 错码统一 ErrRejected。
	exp, expRec, _ := st.Create(Params{Name: "edge-02"}, time.Minute, "admin")
	now = now.Add(2 * time.Minute)
	if _, err := st.Claim(exp, ""); err != ErrRejected {
		t.Fatalf("过期码应拒绝: %v", err)
	}
	rev, revRec, _ := st.Create(Params{Name: "edge-03"}, time.Minute, "admin")
	if err := st.Revoke(revRec.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := st.Claim(rev, ""); err != ErrRejected {
		t.Fatalf("撤销码应拒绝: %v", err)
	}
	if _, err := st.Claim("brg1_deadbeef", ""); err != ErrRejected {
		t.Fatalf("错码应拒绝: %v", err)
	}
	_ = expRec
}

func TestValidateParamsRejectsInjection(t *testing.T) {
	bad := []Params{
		{Name: "UPPER"},
		{Name: "../etc"},
		{Name: "ok", Provider: "bad provider"},
		{Name: "ok", Provider: "prized"},
		{Name: "ok", Profile: "shell"},
		{Name: "ok", Agents: []string{"bash"}},
		{Name: "ok", Roots: []string{"/work/../etc"}},
		{Name: "ok", Roots: []string{"relative"}},
	}
	for _, p := range bad {
		if _, err := ValidateParams(p); err == nil {
			t.Fatalf("应拒绝: %+v", p)
		}
	}
	got, err := ValidateParams(Params{Name: "edge-1", Agents: []string{"codex", "pi"}, Roots: []string{"/work"}})
	if err != nil || strings.Join(got.Agents, ",") != "codex,pi" || got.Profile != ProfileVMSystemd || got.MaxConcurrent != 2 {
		t.Fatalf("默认值不对: %+v %v", got, err)
	}
}

func TestLimiter(t *testing.T) {
	l := NewLimiter(2, 2)
	now := time.Unix(1_800_000_000, 0)
	l.SetNow(func() time.Time { return now })
	if !l.Allow("a") || !l.Allow("a") || l.Allow("a") {
		t.Fatal("burst 用完后应拒绝")
	}
	now = now.Add(time.Minute)
	if !l.Allow("a") {
		t.Fatal("一分钟后应回填")
	}
	if !l.Allow("b") {
		t.Fatal("不同 key 独立")
	}
}
