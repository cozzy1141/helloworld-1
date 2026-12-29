package actionschain

type Run struct {
	Stage   string `json:"stage"`
	RunID   int64  `json:"run_id"`
	HeadSHA string `json:"head_sha"`
	OK      *bool  `json:"ok"`
	Verdict string `json:"verdict"`
}

type Canary struct {
	Pass *bool `json:"pass"`
}

var Stages = []string{"session", "green-gate", "build-deploy"}

// Judge: three runs green (ok=true) on same head + canary pass => PASS;
// any ok=false => FAIL; missing/unknown => UNKNOWN.
func Judge(runs []Run, canary Canary) string {
	byStage := map[string]Run{}
	for _, r := range runs {
		byStage[r.Stage] = r
	}
	head := ""
	for _, s := range Stages {
		r, ok := byStage[s]
		if !ok || r.RunID == 0 || r.HeadSHA == "" || r.OK == nil {
			return "UNKNOWN"
		}
		if !*r.OK {
			return "FAIL"
		}
		if head == "" {
			head = r.HeadSHA
		} else if r.HeadSHA != head {
			return "FAIL"
		}
	}
	if canary.Pass == nil {
		return "UNKNOWN"
	}
	if !*canary.Pass {
		return "FAIL"
	}
	return "PASS"
}
