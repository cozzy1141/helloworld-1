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

func Judge(checks []Check, b Budget) Result {
	var f []string
	add := func(cond bool, name string) {
		if cond {
			f = append(f, name)
		}
	}
	add(len(checks) != RequiredChecks, "check_count")
	for _, c := range checks {
		add(c.Name == "" || c.OK == nil || !*c.OK, "check:"+c.Name)
	}
	vals := []*int64{b.DailyCapBytes, b.UsedTodayBytes, b.EstimateBytes, b.DiskFreeBytes, b.DiskNeedBytes}
	missing := false
	for _, v := range vals {
		missing = missing || v == nil
	}
	add(missing, "budget_missing")
	if !missing {
		invalid := *b.DailyCapBytes <= 0 || *b.EstimateBytes <= 0 || *b.UsedTodayBytes < 0
		add(invalid, "budget_invalid")
		add(!invalid && (*b.UsedTodayBytes+*b.EstimateBytes)*10 > *b.DailyCapBytes*9, "traffic_budget_90pct")
		add(*b.DiskFreeBytes < *b.DiskNeedBytes, "disk_budget")
	}
	add(!b.SingleWriter || b.WriterID == "", "single_writer")
	return Result{OK: len(f) == 0, Failures: f}
}
