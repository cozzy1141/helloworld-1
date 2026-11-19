package server

import (
	"context"
	"net/http"
	"strings"
	"testing"

	"github.com/stickland1101/bridge/internal/client"
)

// /proc/meminfo 的真实片段（含无关行，验证只挑需要的字段）。
const meminfoFixture = `MemTotal:        1849344 kB
MemFree:           84224 kB
MemAvailable:     620416 kB
Buffers:           16384 kB
Cached:           626688 kB
SwapTotal:       3022844 kB
SwapFree:        2674688 kB
Dirty:                 0 kB
`

func TestParseMeminfo(t *testing.T) {
	m := parseMeminfo(meminfoFixture)
	if m.totalKB != 1849344 {
		t.Fatalf("total = %d", m.totalKB)
	}
	if m.availKB != 620416 {
		t.Fatalf("avail = %d", m.availKB)
	}
	if m.swapTotalKB != 3022844 || m.swapFreeKB != 2674688 {
		t.Fatalf("swap = %d/%d", m.swapFreeKB, m.swapTotalKB)
	}

	// 缺字段时必须退化成 0，而不是把整行解析失败传给调用方。
	empty := parseMeminfo("MemFree: 123 kB\n")
	if empty.totalKB != 0 || empty.availKB != 0 {
		t.Fatalf("缺字段被解析成 %+v", empty)
	}
}

func TestParseLoadavgAndUptime(t *testing.T) {
	l1, l5, l15 := parseLoadavg("0.35 0.42 0.51 2/345 6789\n")
	if l1 != 0.35 || l5 != 0.42 || l15 != 0.51 {
		t.Fatalf("loadavg = %v %v %v", l1, l5, l15)
	}
	if u := parseUptime("12345.67 98765.43\n"); int64(u) != 12345 {
		t.Fatalf("uptime = %v", u)
	}
	// 空内容不能 panic。
	if l1, _, _ := parseLoadavg(""); l1 != 0 {
		t.Fatalf("空 loadavg = %v", l1)
	}
	if parseUptime("") != 0 {
		t.Fatal("空 uptime 非 0")
	}
}

// 真实 /proc 必须能采集出可用的数字：内存总量、磁盘总量、进程数都要 > 0。
// 这条用例的价值是防止字段名写错（如 MemAvailable 拼成 MemAvail）时静默返回全零。
func TestCollectSysInfoReadsProc(t *testing.T) {
	si := CollectSysInfo("t", "/")
	if !si.OK {
		t.Fatal("OK = false")
	}
	if si.Name != "t" || si.Host == "" {
		t.Fatalf("基本字段缺失: %+v", si)
	}
	if si.MemTotalM <= 0 || si.MemAvailM <= 0 {
		t.Fatalf("内存字段全零，可能字段名写错: %+v", si)
	}
	if si.MemAvailM > si.MemTotalM {
		t.Fatalf("可用内存大于总量: %+v", si)
	}
	if si.DiskTotal <= 0 {
		t.Fatalf("磁盘总量为零: %+v", si)
	}
	if si.Procs < 1 || si.CPU < 1 {
		t.Fatalf("进程数/核数异常: %+v", si)
	}
	if si.MemUsedP < 0 || si.MemUsedP > 100 {
		t.Fatalf("内存占用率越界: %v", si.MemUsedP)
	}
}

func TestSysInfoEndpointRequiresSignature(t *testing.T) {
	srv := newTestServer(t, Config{})

	unsigned, err := http.Get(srv.URL + "/v1/sysinfo")
	if err != nil {
		t.Fatal(err)
	}
	unsigned.Body.Close()
	if unsigned.StatusCode != http.StatusUnauthorized {
		t.Fatalf("未签名请求返回 %d，应为 401", unsigned.StatusCode)
	}

	// 签名后用 client 走完整链路：签名、解码、字段齐全。
	si := client.New(client.Backend{Name: "t", URL: srv.URL, Token: testToken}).SysInfo(context.Background())
	if si.ErrText != "" {
		t.Fatalf("签名请求失败: %s", si.ErrText)
	}
	if si.Name != "t" || si.MemTotalM <= 0 || si.DiskTotal <= 0 {
		t.Fatalf("画像字段不完整: %+v", si)
	}

	// 只读端点：POST 必须拒绝。
	ts := "1700000000"
	req, _ := http.NewRequest(http.MethodPost, srv.URL+"/v1/sysinfo", strings.NewReader(""))
	req.Header.Set("X-Bridge-Ts", ts)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode == http.StatusOK {
		t.Fatal("POST /v1/sysinfo 不应成功")
	}
}

// 首页把主机画像渲染出来（运维不装 CLI 也能看一眼）。
func TestIndexShowsHostMetrics(t *testing.T) {
	srv := newTestServer(t, Config{})
	resp, err := http.Get(srv.URL + "/")
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	buf := make([]byte, 4096)
	n, _ := resp.Body.Read(buf)
	body := string(buf[:n])
	for _, want := range []string{"内存", "Swap", "负载", "磁盘", "/v1/sysinfo"} {
		if !strings.Contains(body, want) {
			t.Fatalf("首页缺少 %q:\n%s", want, body)
		}
	}
}

func TestDiskUsageBadPath(t *testing.T) {
	if _, _, ok := diskUsage("/nonexistent-bridge-test-path"); ok {
		t.Fatal("不存在的路径不应返回 ok")
	}
}
