package dash

import (
	"encoding/json"
	"strings"
	"testing"
)

// S7 lifecycle (dash-actions-single-field): add-token -> rotate -> delete ->
// list empty (no residue) -> re-add restores exactly one account.
func TestAddTokenLifecycleDeleteReadd(t *testing.T) {
	h, _, puts := tokenDash(t, happyGH(), nil)
	add := func(tok string) string {
		w := doReq(h, "POST", "/api/actions/accounts", "admin", "apw", `{"op":"add-token","token":"`+tok+`"}`)
		if w.Code != 200 {
			t.Fatalf("add-token %s: %d %s", tok, w.Code, w.Body.String())
		}
		if strings.Contains(w.Body.String(), tok) {
			t.Fatalf("token leaked in response")
		}
		var resp struct {
			Account struct {
				ID string `json:"id"`
			} `json:"account"`
			Accounts []struct {
				ID string `json:"id"`
			} `json:"accounts"`
		}
		_ = json.Unmarshal(w.Body.Bytes(), &resp)
		if resp.Account.ID != "" {
			return resp.Account.ID
		}
		if len(resp.Accounts) == 1 {
			return resp.Accounts[0].ID
		}
		t.Fatalf("no account id in %s", w.Body.String())
		return ""
	}
	count := func() int {
		w := doReq(h, "GET", "/api/actions/accounts", "admin", "apw", "")
		var list struct {
			Accounts []map[string]any `json:"accounts"`
		}
		_ = json.Unmarshal(w.Body.Bytes(), &list)
		return len(list.Accounts)
	}
	id := add("tok-life-1")
	if count() != 1 {
		t.Fatalf("after add count=%d want 1", count())
	}
	if id2 := add("tok-life-2"); id2 != id || count() != 1 {
		t.Fatalf("rotate id %q->%q count=%d want same id, 1 account", id, id2, count())
	}
	w := doReq(h, "POST", "/api/actions/accounts", "admin", "apw", `{"op":"delete","id":"`+id+`"}`)
	if w.Code != 200 {
		t.Fatalf("delete: %d %s", w.Code, w.Body.String())
	}
	if count() != 0 {
		t.Fatalf("after delete count=%d want 0 (no residue)", count())
	}
	add("tok-life-3")
	if count() != 1 {
		t.Fatalf("after re-add count=%d want 1", count())
	}
	if len(*puts) != 3 {
		t.Errorf("vault puts=%d want 3 (add+rotate+re-add)", len(*puts))
	}
}
