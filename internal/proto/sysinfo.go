package proto

// SysInfo 是执行端的主机画像，由 GET /v1/sysinfo 返回。
//
// 放在 proto 而不是各自包里，是因为 server 要产出、client 要消费、
// cmd 还要为 local 后端自己拼一份——三处共用同一份定义，字段才不会漂移。
//
// 为什么执行端要吐这些：分流之后重活都跑在远端，"本机监控面板"看不到远端，
// 而 OOM（退出码 137）恰恰发生在远端容器里。把这几个数拉回控制面，
// 选路前就能判断这台机器还能不能接活。
type SysInfo struct {
	OK        bool    `json:"ok"`
	Name      string  `json:"name"`
	Host      string  `json:"host"`
	UptimeS   int64   `json:"uptime_s"`
	Load1     float64 `json:"load1"`
	Load5     float64 `json:"load5"`
	Load15    float64 `json:"load15"`
	CPU       int     `json:"cpu"`
	MemTotalM int64   `json:"mem_total_mb"`
	MemAvailM int64   `json:"mem_avail_mb"`
	MemUsedP  float64 `json:"mem_used_pct"`
	SwapTotal int64   `json:"swap_total_mb"`
	SwapUsedM int64   `json:"swap_used_mb"`
	DiskPath  string  `json:"disk_path"`
	DiskTotal int64   `json:"disk_total_mb"`
	DiskUsed  int64   `json:"disk_used_mb"`
	DiskUsedP float64 `json:"disk_used_pct"`
	Procs     int     `json:"procs"`

	// ErrText 只在客户端侧有意义（拉取失败的原因），不参与序列化。
	ErrText string `json:"-"`
}
