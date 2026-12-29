package cloudflaredverify

type Check struct {
	Name string
	OK   *bool
}

type Budget struct {
	DailyCapBytes  *int64
	UsedTodayBytes *int64
	EstimateBytes  *int64
	DiskFreeBytes  *int64
	DiskTotalBytes *int64
	DiskNeedBytes  *int64
	SingleWriter   bool
	WriterID       string
}

type Result struct {
	OK       bool
	Failures []string
}

const RequiredChecks = 37

// MaxDailyCapBytes is the 10GB/day hard limit for the new server.
const MaxDailyCapBytes = 10000000000

func Judge(checks []Check, b Budget) Result {
	var f []string
	add := func(cond bool, name string) {
		if cond {
			f = append(f, name)
		}
	}
	add(len(checks) != RequiredChecks, "check_count")
	seen := map[string]bool{}
	for _, c := range checks {
		add(c.Name == "" || c.OK == nil || !*c.OK, "check:"+c.Name)
		add(c.Name != "" && seen[c.Name], "check_duplicate:"+c.Name)
		seen[c.Name] = true
	}
	vals := []*int64{b.DailyCapBytes, b.UsedTodayBytes, b.EstimateBytes, b.DiskFreeBytes, b.DiskTotalBytes, b.DiskNeedBytes}
	missing := false
	for _, v := range vals {
		missing = missing || v == nil
	}
	add(missing, "budget_missing")
	if !missing {
		invalid := *b.DailyCapBytes <= 0 || *b.EstimateBytes <= 0 || *b.UsedTodayBytes < 0 ||
			*b.DiskTotalBytes <= 0 || *b.DiskFreeBytes < 0 || *b.DiskFreeBytes > *b.DiskTotalBytes || *b.DiskNeedBytes < 0
		add(invalid, "budget_invalid")
		add(*b.DailyCapBytes > MaxDailyCapBytes, "traffic_cap_over_10g")
		add(!invalid && (*b.UsedTodayBytes+*b.EstimateBytes)*10 > *b.DailyCapBytes*9, "traffic_budget_90pct")
		add(*b.DiskFreeBytes < *b.DiskNeedBytes, "disk_budget")
		add(!invalid && (*b.DiskTotalBytes-*b.DiskFreeBytes+*b.DiskNeedBytes)*100 > *b.DiskTotalBytes*70, "disk_over_70pct")
	}
	add(!b.SingleWriter || b.WriterID == "", "single_writer")
	return Result{OK: len(f) == 0, Failures: f}
}
