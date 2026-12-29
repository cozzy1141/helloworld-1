package main

import (
	"encoding/json"
	"fmt"
	"io"
	"os"

	"github.com/stickland1101/bridge/internal/envelope"
	"github.com/stickland1101/bridge/internal/verify"
)

// kernel6JudgeResult is one shadow judgement of a settlement envelope
// through the minimal kernel (envelope.Validate + verify.Registry
// dedup). Shadow only: it signs nothing in production state.
type kernel6JudgeResult struct {
	TaskID    string   `json:"task_id"`
	State     string   `json:"state"`
	Reasons   []string `json:"reasons,omitempty"`
	Hash      string   `json:"hash"`
	Duplicate bool     `json:"duplicate"`
	Shadow    bool     `json:"shadow"`
}

func kernel6JudgeOne(reg *verify.Registry, b []byte) (kernel6JudgeResult, error) {
	e, err := envelope.ParseJSON(b)
	if err != nil {
		return kernel6JudgeResult{}, err
	}
	state, reasons := e.Validate()
	hash := e.Hash()
	_, dup := reg.Register(hash)
	return kernel6JudgeResult{
		TaskID: e.TaskID, State: string(state), Reasons: reasons,
		Hash: hash, Duplicate: dup, Shadow: true,
	}, nil
}

func kernel6JudgeEnvelopes(inputs [][]byte) ([]kernel6JudgeResult, error) {
	reg := verify.NewRegistry()
	out := make([]kernel6JudgeResult, 0, len(inputs))
	for i, b := range inputs {
		r, err := kernel6JudgeOne(reg, b)
		if err != nil {
			return nil, fmt.Errorf("envelope %d: %w", i, err)
		}
		out = append(out, r)
	}
	return out, nil
}

func kernel6ReadInputs(paths []string) ([][]byte, error) {
	if len(paths) == 0 {
		b, err := io.ReadAll(os.Stdin)
		return [][]byte{b}, err
	}
	inputs := make([][]byte, 0, len(paths))
	for _, p := range paths {
		b, err := os.ReadFile(p)
		if err != nil {
			return nil, err
		}
		inputs = append(inputs, b)
	}
	return inputs, nil
}

// cmdKernel6 is the first production caller of the kernel6 packages:
// `bridge kernel6 judge-envelope [FILE...]` (no file: stdin). Read-only
// shadow judgement; exit 2 only on usage/parse failure.
func kernel6ArgsOK(args []string) bool {
	return len(args) > 0 && args[0] == "judge-envelope"
}

func cmdKernel6(args []string) {
	if !kernel6ArgsOK(args) {
		fmt.Fprintln(os.Stderr, "usage: bridge kernel6 judge-envelope [FILE...]")
		os.Exit(2)
	}
	inputs, err := kernel6ReadInputs(args[1:])
	if err == nil {
		var results []kernel6JudgeResult
		results, err = kernel6JudgeEnvelopes(inputs)
		if err == nil {
			enc := json.NewEncoder(os.Stdout)
			enc.SetEscapeHTML(false)
			_ = enc.Encode(results)
			return
		}
	}
	fmt.Fprintln(os.Stderr, err)
	os.Exit(2)
}
