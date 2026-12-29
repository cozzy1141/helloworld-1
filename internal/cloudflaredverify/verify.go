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
	if len(checks) != RequiredChecks {
		f = append(f, "check_count")
	}
	for _, c := range checks {
		if c.Name == "" || c.OK == nil || !*c.OK {
			f = append(f, "check:"+c.Name)
		}
	}
	if b.DailyCapBytes == nil || b.UsedTodayBytes == nil || b.EstimateBytes == nil || b.DiskFreeBytes == nil || b.DiskNeedBytes == nil {
		f = append(f, "budget_missing")
	} else {
		if *b.DailyCapBytes <= 0 || *b.EstimateBytes <= 0 || *b.UsedTodayBytes < 0 {
			f = append(f, "budget_invalid")
		} else if (*b.UsedTodayBytes+*b.EstimateBytes)*10 > *b.DailyCapBytes*9 {
			f = append(f, "traffic_budget_90pct")
		}
		if *b.DiskFreeBytes < *b.DiskNeedBytes {
			f = append(f, "disk_budget")
		}
	}
	if !b.SingleWriter || b.WriterID == "" {
		f = append(f, "single_writer")
	}
	return Result{OK: len(f) == 0, Failures: f}
}
