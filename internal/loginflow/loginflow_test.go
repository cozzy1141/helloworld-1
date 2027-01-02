package loginflow

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// change_kind=parser+api; S1-S8 then_hash=bc8d08a2ee1ee1644e193aa7ad4a9c2c5b10a0d82027fdb9e8d657f147a14c75
var museDomains = []string{".muse.ai", ".meta.com"}

func TestParseCaptureThreeFormats(t *testing.T) {
	now := time.Unix(1800000000, 0)
	js := `[{"name":"sess","value":"SECRET1","domain":".muse.ai","path":"/","expirationDate":1900000000},{"name":"m","value":"SECRET2","domain":".meta.com"},{"name":"x","value":"drop","domain":".example.com"}]`
	c, err := ParseCapture(js, museDomains, now)
	if err != nil || c.Format != "json" || len(c.Cookies) != 2 || !strings.Contains(c.Header(), "sess=SECRET1") || strings.Contains(c.Header(), "drop") {
		t.Fatalf("json capture=%+v err=%v", c, err)
	}
	ns := "# Netscape HTTP Cookie File\n.muse.ai\tTRUE\t/\tTRUE\t1900000000\tsess\tSECRET1\n.meta.com\tTRUE\t/\tTRUE\t1900000000\tm\tSECRET2\n"
	c, err = ParseCapture(ns, museDomains, now)
	if err != nil || c.Format != "netscape" || len(c.Cookies) != 2 {
		t.Fatalf("netscape=%+v err=%v", c, err)
	}
	c, err = ParseCapture("Cookie: sess=SECRET1; m=SECRET2", museDomains, now)
	if err != nil || c.Format != "header" || len(c.Cookies) != 2 {
		t.Fatalf("header=%+v err=%v", c, err)
	}
}

func TestParseCaptureStepErrors(t *testing.T) {
	now := time.Unix(1800000000, 0)
	cases := []struct{ raw, step string }{
		{"", "format"},
		{`[{"name":`, "format"},
		{`[{"name":"a","value":"v","domain":".example.com"}]`, "domain"},
		{`[{"name":"a","value":"v","domain":".muse.ai","expirationDate":1000}]`, "expired"},
		{strings.Repeat("a=1;", 40000), "format"},
	}
	for _, tc := range cases {
		_, err := ParseCapture(tc.raw, museDomains, now)
		var se *StepError
		if !errors.As(err, &se) || se.Step != tc.step {
			t.Fatalf("raw %.20q err=%v want step %s", tc.raw, err, tc.step)
		}
		if strings.Contains(err.Error(), "SECRET") {
			t.Fatalf("error leaks cookie: %v", err)
		}
	}
}

type fakeStore struct{ name, secret string }
func (f *fakeStore) Put(ctx context.Context, name, username, secret string, hosts []string) (string, error) {
	f.name, f.secret = name, secret
	return "cred://" + name, nil
}
type fakeInject struct{ ref AccountRef }
func (f *fakeInject) Inject(ctx context.Context, ref AccountRef) error { f.ref = ref; return nil }
type fakeCanary struct{}
func (fakeCanary) Check(ctx context.Context, id string) (Identity, error) {
	q := 42
	return Identity{Email: "a@example.com", AuthState: "online", QuotaPercent: &q}, nil
}

func TestFlowMuseEndToEndMock(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/auth/check" || !strings.Contains(r.Header.Get("Cookie"), "sess=SECRET1") {
			w.WriteHeader(401); return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true,"user":{"email":"a@example.com"},"quota_percent":42}`))
	}))
	defer srv.Close()
	store, inj := &fakeStore{}, &fakeInject{}
	flow := Flow{Adapter: &MuseAdapter{Origin: srv.URL}, Store: store, Injector: inj, Canary: fakeCanary{}}
	res, err := flow.Run(context.Background(), `[{"name":"sess","value":"SECRET1","domain":".muse.ai"},{"name":"m","value":"SECRET2","domain":".meta.com"}]`, "paste")
	if err != nil {
		t.Fatal(err)
	}
	if res.Email != "a@example.com" || res.AuthState != "online" || res.Canary != "pass" || res.QuotaPercent == nil || *res.QuotaPercent != 42 {
		t.Fatalf("result=%+v", res)
	}
	if !strings.HasPrefix(res.CredRef, "cred://login/muse/") || inj.ref.CredRef != res.CredRef {
		t.Fatalf("ref=%q inject=%+v", res.CredRef, inj.ref)
	}
	if strings.Contains(res.Email+res.CredRef+res.ID, "SECRET") {
		t.Fatalf("result leaks cookie %+v", res)
	}
}

func TestFlowValidate401Step(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(401) }))
	defer srv.Close()
	flow := Flow{Adapter: &MuseAdapter{Origin: srv.URL}, Store: &fakeStore{}, Injector: &fakeInject{}, Canary: fakeCanary{}}
	_, err := flow.Run(context.Background(), "sess=SECRET1", "paste")
	var se *StepError
	if !errors.As(err, &se) || se.Step != "validate" {
		t.Fatalf("err=%v want validate step", err)
	}
}

func TestBookmarkletBoundary(t *testing.T) {
	b := Bookmarklet()
	if !strings.HasPrefix(b, "javascript:") || !strings.Contains(b, "document.cookie") || !strings.Contains(b, "clipboard") {
		t.Fatalf("bookmarklet=%s", b)
	}
	if strings.Contains(b, "fetch(") {
		t.Fatalf("bookmarklet must not exfiltrate: %s", b)
	}
}
