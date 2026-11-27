package main

import (
	"errors"
	"strings"
	"testing"
	"time"
)

// TestCodegCLITimeout 回归 3m0s 被 codeg-cli 拒绝的问题：Go duration 的
// String() 会带 0 单位，必须换成纯秒数。
func TestCodegCLITimeout(t *testing.T) {
	cases := []struct {
		in   time.Duration
		want string
	}{
		{3 * time.Minute, "180s"},
		{90 * time.Second, "90s"},
		{0, "180s"},
		{1500 * time.Millisecond, "1s"},
		{2 * time.Hour, "7200s"},
	}
	for _, c := range cases {
		got := codegCLITimeout(c.in)
		if got != c.want {
			t.Errorf("codegCLITimeout(%v) = %q, want %q", c.in, got, c.want)
		}
		if strings.Contains(got, "m0s") || strings.Contains(got, "h0m") {
			t.Errorf("codegCLITimeout(%v) = %q 含零值单位", c.in, got)
		}
	}
}

// TestVerifyAdaptersAggregates 保证 status 会对每个远端后端各出一行，
// 单个后端失败不影响其他后端的结果，同时把首个错误带回。
func TestVerifyAdaptersAggregates(t *testing.T) {
	boom := errors.New("dial tcp: refused")
	rows, err := verifyAdapters("/work/x", []string{"a", "b", "c"}, func(name string) (bool, error) {
		switch name {
		case "a":
			return true, nil
		case "b":
			return false, nil
		default:
			return false, boom
		}
	})
	if !errors.Is(err, boom) {
		t.Fatalf("err = %v, want %v", err, boom)
	}
	if len(rows) != 3 {
		t.Fatalf("rows = %d, want 3", len(rows))
	}
	if rows[0].Backend != "a" || !rows[0].Exists || rows[0].Error != "" {
		t.Errorf("a = %+v", rows[0])
	}
	if rows[1].Exists || rows[1].Error == "" {
		t.Errorf("b = %+v，缺失时应带原因", rows[1])
	}
	if !strings.Contains(rows[2].Error, "refused") {
		t.Errorf("c = %+v，应保留 stat 错误", rows[2])
	}
}
