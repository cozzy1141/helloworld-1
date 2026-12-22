package client

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestHealthSessionsObservedPresence(t *testing.T) {
	cases := []struct {
		name string
		body string
		want bool
	}{
		{"present-zero", `{"ok":true,"name":"a","sessions":0}`, true},
		{"present-count", `{"ok":true,"name":"a","sessions":2}`, true},
		{"missing", `{"ok":true,"name":"a"}`, false},
		{"null", `{"ok":true,"name":"a","sessions":null}`, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(tc.body))
			}))
			defer srv.Close()
			h := New(Backend{Name: "a", URL: srv.URL, Token: "x"}).Health(context.Background())
			if h.ErrText != "" || !h.OK {
				t.Fatalf("health failed: %+v", h)
			}
			if h.SessionsObserved != tc.want {
				t.Fatalf("SessionsObserved=%v want %v body=%s", h.SessionsObserved, tc.want, tc.body)
			}
		})
	}
}
