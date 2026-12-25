package main

import (
	"bytes"
	"encoding/json"
	"path/filepath"
	"testing"
)

func runMailboxJSON(t *testing.T, args ...string) map[string]any {
	t.Helper()
	var buf bytes.Buffer
	if err := runMailbox(args, &buf); err != nil {
		t.Fatalf("runMailbox %v: %v (out=%s)", args, err, buf.String())
	}
	var m map[string]any
	if err := json.Unmarshal(buf.Bytes(), &m); err != nil {
		t.Fatalf("runMailbox %v output not JSON: %v (%s)", args, err, buf.String())
	}
	return m
}

func TestMailboxCLISendPollAckIdempotent(t *testing.T) {
	db := filepath.Join(t.TempDir(), "bridge.db")

	bind := runMailboxJSON(t, "-db", db, "bind", "-lane", "session-b", "-lease", "lease-1")
	if bind["lane_id"] != "session-b" || bind["lease_epoch"] != float64(1) {
		t.Fatalf("bind = %v", bind)
	}

	sendArgs := []string{"-db", db, "send", "-from", "session-a", "-to", "session-b",
		"-dedup-key", "k1", "-kind", "event", "-body", "hello"}
	s1 := runMailboxJSON(t, sendArgs...)
	msg1, _ := s1["message"].(map[string]any)
	if msg1 == nil || msg1["id"] == "" || s1["duplicate"] != false {
		t.Fatalf("send1 = %v", s1)
	}
	s2 := runMailboxJSON(t, sendArgs...)
	msg2, _ := s2["message"].(map[string]any)
	if s2["duplicate"] != true || msg2["id"] != msg1["id"] {
		t.Fatalf("dedup resend must return original with duplicate=true: %v vs %v", s2, s1)
	}

	poll := runMailboxJSON(t, "-db", db, "poll", "-lane", "session-b")
	msgs, _ := poll["messages"].([]any)
	if len(msgs) != 1 {
		t.Fatalf("poll after dedup resend must have exactly 1 message: %v", poll)
	}

	ack := runMailboxJSON(t, "-db", db, "ack", "-lane", "session-b", "-message", msg1["id"].(string))
	ackObj, _ := ack["ack"].(map[string]any)
	if ackObj == nil || ackObj["result"] != "ok" {
		t.Fatalf("ack = %v", ack)
	}

	poll2 := runMailboxJSON(t, "-db", db, "poll", "-lane", "session-b")
	if msgs, _ := poll2["messages"].([]any); len(msgs) != 0 {
		t.Fatalf("poll after ack must be empty: %v", poll2)
	}
}

func TestMailboxCLIAckStaleLeaseRejected(t *testing.T) {
	db := filepath.Join(t.TempDir(), "bridge.db")
	runMailboxJSON(t, "-db", db, "bind", "-lane", "session-b", "-lease", "lease-1")
	s := runMailboxJSON(t, "-db", db, "send", "-from", "session-a", "-to", "session-b",
		"-dedup-key", "k1", "-body", "x")
	id := s["message"].(map[string]any)["id"].(string)
	var buf bytes.Buffer
	err := runMailbox([]string{"-db", db, "ack", "-lane", "session-b", "-message", id,
		"-lease", "lease-old", "-epoch", "1"}, &buf)
	if err == nil {
		t.Fatalf("ack with stale lease must fail, out=%s", buf.String())
	}
}
