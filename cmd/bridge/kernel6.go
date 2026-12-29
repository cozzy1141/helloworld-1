package main

// Red stub: kernel6 caller not wired yet. Frozen tests in
// kernel6_test.go must fail by assertion against this stub.
type kernel6JudgeResult struct {
	TaskID    string   `json:"task_id"`
	State     string   `json:"state"`
	Reasons   []string `json:"reasons,omitempty"`
	Hash      string   `json:"hash"`
	Duplicate bool     `json:"duplicate"`
	Shadow    bool     `json:"shadow"`
}

func kernel6JudgeEnvelopes(inputs [][]byte) ([]kernel6JudgeResult, error) {
	out := make([]kernel6JudgeResult, 0, len(inputs))
	for range inputs {
		out = append(out, kernel6JudgeResult{State: "unverified", Reasons: []string{"not_wired"}, Shadow: true})
	}
	return out, nil
}

func cmdKernel6(args []string) {}
