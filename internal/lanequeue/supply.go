package lanequeue

import (
	"bufio"
	"context"
	"crypto/sha1"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"strings"
	"time"
)

// DeriveSupplyDispatchID is the supply-side idempotency key: the same
// repo+branch always derives the same dispatch_id, so keeper/main-session
// re-supply dedups against the existing ticket instead of double-dispatching
// under a fresh id. Explicit dispatch_id always wins (compat).
func DeriveSupplyDispatchID(repo, branch string) string {
	sum := sha1.Sum([]byte(strings.TrimSpace(repo) + "\x00" + strings.TrimSpace(branch)))
	return "supply-" + hex.EncodeToString(sum[:])
}

// SupplyItem is one JSONL line of a batch supply file (task-book list).
type SupplyItem struct {
	Repo       string `json:"repo"`
	Branch     string `json:"branch"`
	Marker     string `json:"marker,omitempty"`
	TaskClass  string `json:"task_class,omitempty"`
	Priority   int    `json:"priority,omitempty"`
	AgentType  string `json:"agent_type"`
	WorkingDir string `json:"working_dir"`
	PromptRef  string `json:"prompt_ref,omitempty"`
	Prompt     string `json:"prompt,omitempty"`
	DispatchID string `json:"dispatch_id,omitempty"`
	TTLSeconds int64  `json:"ttl_seconds,omitempty"`
}

type SupplyItemResult struct {
	Line       int    `json:"line"`
	DispatchID string `json:"dispatch_id,omitempty"`
	TicketID   string `json:"ticket_id,omitempty"`
	Dedup      bool   `json:"dedup,omitempty"`
	Error      string `json:"error,omitempty"`
}

type SupplyBatchResult struct {
	Enqueued int                `json:"enqueued"`
	Deduped  int                `json:"deduped"`
	Failed   int                `json:"failed"`
	Items    []SupplyItemResult `json:"items"`
}

// EnqueueBatchJSONL enqueues one ticket per JSONL line. A bad line is
// reported per-item and never fails the batch. Blank lines are skipped
// (not counted). TTL: per-item ttl_seconds, else 0 = store default path
// (no invented cap here; deadline semantics stay with Enqueue).
func (s *Store) EnqueueBatchJSONL(ctx context.Context, r io.Reader) (SupplyBatchResult, error) {
	var out SupplyBatchResult
	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 0, 64*1024), 4*1024*1024)
	line := 0
	for sc.Scan() {
		line++
		raw := strings.TrimSpace(sc.Text())
		if raw == "" {
			continue
		}
		var it SupplyItem
		if err := json.Unmarshal([]byte(raw), &it); err != nil {
			out.Failed++
			out.Items = append(out.Items, SupplyItemResult{Line: line, Error: fmt.Sprintf("parse: %v", err)})
			continue
		}
		if strings.TrimSpace(it.DispatchID) == "" && (strings.TrimSpace(it.Repo) == "" || strings.TrimSpace(it.Branch) == "") {
			out.Failed++
			out.Items = append(out.Items, SupplyItemResult{Line: line, Error: "repo+branch required when dispatch_id empty"})
			continue
		}
		var ttl time.Duration
		if it.TTLSeconds > 0 {
			ttl = time.Duration(it.TTLSeconds) * time.Second
		}
		res, err := s.Enqueue(ctx, EnqueueRequest{
			DispatchID: it.DispatchID, Repo: it.Repo, Branch: it.Branch,
			AgentType: it.AgentType, WorkingDir: it.WorkingDir,
			PromptRef: it.PromptRef, Prompt: it.Prompt,
			TaskClass: it.TaskClass, Priority: it.Priority, TTL: ttl,
		})
		if err != nil {
			out.Failed++
			out.Items = append(out.Items, SupplyItemResult{Line: line, Error: err.Error()})
			continue
		}
		ir := SupplyItemResult{Line: line, DispatchID: res.Ticket.DispatchID, TicketID: res.Ticket.TicketID, Dedup: res.Dedup}
		if res.Dedup {
			out.Deduped++
		} else {
			out.Enqueued++
		}
		out.Items = append(out.Items, ir)
	}
	if err := sc.Err(); err != nil {
		return out, fmt.Errorf("lanequeue: read supply batch: %w", err)
	}
	return out, nil
}
