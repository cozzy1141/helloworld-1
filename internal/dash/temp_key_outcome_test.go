package dash

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"os"
	"strings"
	"testing"
	"time"
)

// Full chain with a fake upstream: admit two members (probe double-200),
// TEMP_MODEL alias points at the head, 429x2 isolates head and transfers to
// the next member, 402x1 isolates the second, plaintext never lands in
// models.json or the DB file.
func TestTempKeyOutcomeTransferChainAndAlias(t *testing.T) {
	c, _, _, modelsPath := setupTempKeysDash(t)
	srv, _ := newTempKeyMockUpstream(t)
	h := c.Handler("")

	add := func(name string, ttl *float64) map[string]any {
		body := map[string]any{"name": name, "secret": tempKeyGoodSecret,
			"base_url": srv.URL + "/v1", "model": "m1", "api": "openai-completions"}
		if ttl != nil {
			body["ttl_hours"] = *ttl
		}
		raw, _ := json.Marshal(body)
		w := doReq(h, "POST", "/api/temp-keys", "admin", "apw", string(raw))
		if w.Code != http.StatusOK {
			t.Fatalf("add %s status=%d body=%s", name, w.Code, w.Body.String())
		}
		if bytes.Contains(w.Body.Bytes(), []byte(tempKeyGoodSecret)) {
			t.Fatal("add response echoed secret")
		}
		var out map[string]any
		if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
			t.Fatal(err)
		}
		return out
	}
	one := 1.0
	add("alpha", &one)
	add("beta2", nil)

	rows, _, err := c.listTempKeyPool(context.Background())
	if err != nil || len(rows) != 2 {
		t.Fatalf("rows=%v err=%v", rows, err)
	}
	for _, r := range rows {
		if r.Name == "alpha" {
			ttl := time.Until(time.UnixMilli(r.ExpiresAtMS))
			if ttl < 50*time.Minute || ttl > 70*time.Minute {
				t.Fatalf("alpha ttl_hours=1 expires in %v", ttl)
			}
		}
		if r.Name == "beta2" {
			ttl := time.Until(time.UnixMilli(r.ExpiresAtMS))
			if ttl < 71*time.Hour || ttl > 73*time.Hour {
				t.Fatalf("beta2 default ttl 72h, expires in %v", ttl)
			}
		}
	}

	w := doReq(h, "GET", "/api/temp-keys", "admin", "apw", "")
	if !strings.Contains(w.Body.String(), `"temp_model":"temp-key-alpha/m1"`) {
		t.Fatalf("alias missing: %s", w.Body.String())
	}

	outcome := func(name string, status int) map[string]any {
		raw, _ := json.Marshal(map[string]any{"name": name, "http_status": status, "apply": true})
		w := doReq(h, "POST", "/api/temp-keys/outcome", "admin", "apw", string(raw))
		if w.Code != http.StatusOK {
			t.Fatalf("outcome %s %d status=%d body=%s", name, status, w.Code, w.Body.String())
		}
		var out map[string]any
		if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
			t.Fatal(err)
		}
		return out
	}
	// 400 does not count toward the breaker.
	if out := outcome("alpha", 400); out["consecutive_failures"] != float64(0) {
		t.Fatalf("400 counted: %v", out)
	}
	if out := outcome("alpha", 429); out["action"] != "hold" {
		t.Fatalf("429x1: %v", out)
	}
	out := outcome("alpha", 503)
	if out["action"] != "isolate" || out["next_member"] != "beta2" ||
		out["temp_model"] != "temp-key-beta2/m1" {
		t.Fatalf("503x2 transfer: %v", out)
	}
	// 402 isolates on first hit; pool then empty.
	out = outcome("beta2", 402)
	if out["action"] != "isolate" || out["reason"] != "quota_exhausted" || out["temp_model"] != "" {
		t.Fatalf("402x1: %v", out)
	}
	rows, _, _ = c.listTempKeyPool(context.Background())
	for _, r := range rows {
		if r.State != "isolated" {
			t.Fatalf("row not isolated: %+v", r)
		}
	}
	raw, _ := os.ReadFile(modelsPath)
	if bytes.Contains(raw, []byte(tempKeyGoodSecret)) || bytes.Contains(raw, []byte("temp-key-alpha")) {
		t.Fatalf("models.json leak/residue:\n%s", raw)
	}
	if dbRaw, err := os.ReadFile(c.tempKeyDBPath()); err == nil &&
		bytes.Contains(dbRaw, []byte(tempKeyGoodSecret)) {
		t.Fatal("plaintext secret in DB file")
	}
}
