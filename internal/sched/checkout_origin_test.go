package sched

import (
	"strings"
	"testing"
)

func TestClassifyCheckoutOriginFailure(t *testing.T) {
	cases := []struct {
		name       string
		rc         int
		refs       int
		configured string
		effective  string
		stderr     string
		wantKind   string
		wantLabel  string
		wantRaw    string
	}{
		{
			name: "dns", rc: 128,
			configured: "https://code.example/stickland1101/newapi.git",
			effective:  "https://code.example/v1/cred/v1/git/git/github/stickland1101/newapi.git",
			stderr:     "fatal: unable to access 'https://code.example/x': Could not resolve host: code.example",
			wantKind:   OriginFailureDNS, wantLabel: "DNS 解析失败", wantRaw: "Could not resolve host",
		},
		{
			name: "403", rc: 128,
			configured: "https://code.example/stickland1101/newapi.git",
			effective:  "https://code.example/v1/cred/v1/git/git/github/stickland1101/newapi.git",
			stderr:     "fatal: unable to access 'https://code.example/x': The requested URL returned error: 403",
			wantKind:   "http-403", wantLabel: "HTTP 403", wantRaw: "returned error: 403",
		},
		{
			name: "404", rc: 128,
			configured: "https://code.example/stickland1101/newapi.git",
			effective:  "https://code.example/v1/cred/v1/git/git/github/stickland1101/newapi.git",
			stderr:     "fatal: unable to access 'https://code.example/x': The requested URL returned error: 404",
			wantKind:   "http-404", wantLabel: "HTTP 404", wantRaw: "returned error: 404",
		},
		{
			name: "no insteadOf", rc: 128,
			configured: "https://code.example/stickland1101/newapi.git",
			effective:  "https://code.example/stickland1101/newapi.git",
			stderr:     "fatal: could not read Username for 'https://code.example': terminal prompts disabled",
			wantKind:   OriginFailureNoInsteadOf, wantLabel: "insteadOf", wantRaw: "could not read Username",
		},
		{
			name: "empty", rc: 0, refs: 0,
			configured: "https://code.example/stickland1101/newapi.git",
			effective:  "https://code.example/v1/cred/v1/git/git/github/stickland1101/newapi.git",
			wantKind:   OriginFailureEmpty, wantLabel: "空载", wantRaw: "0 refs",
		},
		{
			name: "ready", rc: 0, refs: 3,
			configured: "https://code.example/stickland1101/newapi.git",
			effective:  "https://code.example/v1/cred/v1/git/git/github/stickland1101/newapi.git",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			kind, detail := ClassifyCheckoutOriginFailure(tc.rc, tc.refs, tc.configured, tc.effective, tc.stderr)
			if kind != tc.wantKind {
				t.Fatalf("kind=%q want %q detail=%q", kind, tc.wantKind, detail)
			}
			if tc.wantKind == "" {
				if detail != "" {
					t.Fatalf("reachable detail should be empty: %q", detail)
				}
				return
			}
			if !strings.Contains(detail, tc.wantRaw) {
				t.Fatalf("detail lost original %q: %q", tc.wantRaw, detail)
			}
			p := CheckoutProbe{
				Exists: true, GitDir: true, HeadOK: true,
				Origin:            "https://code.example/stickland1101/newapi.git",
				OriginFailureKind: kind, Detail: detail,
			}
			reason := p.NotReadyReason()
			if !strings.Contains(reason, "不可达") ||
				!strings.Contains(reason, tc.wantLabel) ||
				!strings.Contains(reason, tc.wantRaw) {
				t.Fatalf("NotReadyReason not classifiable: %q", reason)
			}
		})
	}
}

func TestSanitizeOriginDetailRedactsUserinfo(t *testing.T) {
	got := SanitizeOriginDetail("fatal: unable to access 'https://user:secret@code.example/r.git': error 403")
	if strings.Contains(got, "user") || strings.Contains(got, "secret") {
		t.Fatalf("userinfo leaked: %q", got)
	}
	if !strings.Contains(got, "https://<redacted>@code.example/r.git") ||
		!strings.Contains(got, "error 403") {
		t.Fatalf("detail lost diagnostic text: %q", got)
	}
}
