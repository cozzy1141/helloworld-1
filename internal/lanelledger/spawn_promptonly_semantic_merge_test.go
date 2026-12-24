package lanelledger

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// Semantic merge: beta streaming unlimited scan + payload tri-state Checked.
func TestPromptOnlySemanticMerge(t *testing.T) {
	dir := t.TempDir()
	// >8MiB prompt-only: beta stream decides true, checked.
	big := filepath.Join(dir, "big.jsonl")
	line := `{"k":"user_message_chunk","p":{"text":"` + strings.Repeat("x", 1<<20) + `"}}` + "\n"
	if err := os.WriteFile(big, []byte(strings.Repeat(line, 10)), 0o644); err != nil {
		t.Fatal(err)
	}
	if po, checked := transcriptPromptOnlyChecked(big); !po || !checked {
		t.Fatalf("big prompt-only po=%v checked=%v want true/true", po, checked)
	}
	// Cache hit: second call same verdict (file unchanged).
	if po, checked := transcriptPromptOnlyChecked(big); !po || !checked {
		t.Fatalf("cache hit po=%v checked=%v", po, checked)
	}
	// Unreadable: unknown, not in denominator.
	if po, checked := transcriptPromptOnlyChecked(filepath.Join(dir, "missing.jsonl")); po || checked {
		t.Fatalf("missing po=%v checked=%v want false/false", po, checked)
	}
	// Agent output positively observed: checked, not prompt-only.
	agent := filepath.Join(dir, "agent.jsonl")
	os.WriteFile(agent, []byte("{\"k\":\"agent_message_chunk\"}\n"), 0o644)
	if po, checked := transcriptPromptOnlyChecked(agent); po || !checked {
		t.Fatalf("agent po=%v checked=%v want false/true", po, checked)
	}
	// Empty: unknown.
	empty := filepath.Join(dir, "empty.jsonl")
	os.WriteFile(empty, nil, 0o644)
	if po, checked := transcriptPromptOnlyChecked(empty); po || checked {
		t.Fatalf("empty po=%v checked=%v want false/false", po, checked)
	}
}
