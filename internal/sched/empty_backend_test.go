package sched

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

// KAGGLE-ALIAS-503 B: empty_backend is supply state, not a failure. It must
// not count toward spawn/model failure rates or trigger failure cooldown.
// backend_busy remains a true failure (PASS_TO_PASS).
func TestEmptyBackendNotCountedAsFailure(t *testing.T) {
	for _, reason := range []string{
		"relay 503（后端空载）",
		"failure_class=empty_backend endpoint=kaggle-balsercamps-3",
		"empty_backend",
	} {
		if !IsEmptyBackendReason(reason) {
			t.Fatalf("IsEmptyBackendReason(%q)=false", reason)
		}
	}
	for _, reason := range []string{"backend_busy server busy", "mcp_tunnel dial failed", "http 503: down"} {
		if IsEmptyBackendReason(reason) {
			t.Fatalf("IsEmptyBackendReason(%q)=true, true failure misclassified", reason)
		}
	}
	dir := t.TempDir()
	path := filepath.Join(dir, "colab-health.json")
	st := &ColabRuntimeState{HealthPath: path}
	now := time.Unix(1_800_000_000, 0)
	for i := 0; i < 3; i++ {
		if err := st.NoteFailureFor("kaggle-balsercamps-3", "inst-1", "relay 503（后端空载）", now, 1, 300); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := os.Stat(path); err == nil {
		h := rawHealthBackend(t, path, "kaggle-balsercamps-3")
		if f, _ := h["consecutive_failures"].(float64); f != 0 {
			t.Fatalf("empty_backend must not count failures: %+v", h)
		}
		if c, _ := h["cooldown_until"].(float64); c != 0 {
			t.Fatalf("empty_backend must not cooldown: %+v", h)
		}
	}
	if err := st.NoteFailureFor("kaggle-balsercamps-3", "inst-1", "backend_busy server busy", now, 1, 300); err != nil {
		t.Fatal(err)
	}
	h := rawHealthBackend(t, path, "kaggle-balsercamps-3")
	if h == nil || int(h["consecutive_failures"].(float64)) != 1 ||
		int64(h["cooldown_until"].(float64)) != now.Add(300*time.Second).Unix() {
		t.Fatalf("backend_busy must still count+cooldown: %+v", h)
	}
}
