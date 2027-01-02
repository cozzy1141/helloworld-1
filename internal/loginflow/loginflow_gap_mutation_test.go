package loginflow

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

// Mutation补测: canary auth vs non-auth failure states, netscape missing
// required domain, header format domain exemption.
type errCanary struct{ err error }

func (c errCanary) Check(ctx context.Context, id string) (Identity, error) {
	return Identity{}, c.err
}

func gapFlow(t *testing.T, canaryErr error) (Result, error) {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"ok":true,"user":{"email":"a@example.com"},"quota_percent":42}`))
	}))
	t.Cleanup(srv.Close)
	flow := Flow{Adapter: &MuseAdapter{Origin: srv.URL}, Store: &fakeStore{},
		Injector: &fakeInject{}, Canary: errCanary{err: canaryErr}}
	return flow.Run(context.Background(), "sess=FAKE1; m=FAKE2", "paste")
}

func TestGapCanaryAuthFailureNeedsAuth(t *testing.T) {
	res, err := gapFlow(t, errors.New("needs_auth"))
	var se *StepError
	if !errors.As(err, &se) || se.Step != "canary" {
		t.Fatalf("err=%v want step=canary", err)
	}
	if res.AuthState != "needs_auth" || res.Canary != "unknown" {
		t.Fatalf("auth canary failure res=%+v want needs_auth/unknown", res)
	}
}

func TestGapCanaryNonAuthFailureUnknown(t *testing.T) {
	res, err := gapFlow(t, errors.New("daemon timeout"))
	if err == nil {
		t.Fatalf("canary failure must error")
	}
	if res.AuthState != "unknown" {
		t.Fatalf("non-auth canary failure auth_state=%q want unknown (not online, not needs_auth)", res.AuthState)
	}
}

func TestGapParseCaptureNetscapeMissingDomain(t *testing.T) {
	now := time.Unix(1800000000, 0)
	ns := ".muse.ai\tTRUE\t/\tTRUE\t1900000000\tsess\tFAKE1\n"
	_, err := ParseCapture(ns, museDomains, now)
	var se *StepError
	if !errors.As(err, &se) || se.Step != "domain" {
		t.Fatalf("netscape missing meta err=%v want step=domain", err)
	}
	// Header format has no domain metadata: accepted, adapter validates.
	c, err := ParseCapture("sess=FAKE1", museDomains, now)
	if err != nil || c.Format != "header" || len(c.Cookies) != 1 {
		t.Fatalf("header capture=%+v err=%v", c, err)
	}
	// Subdomain of a required domain counts as present.
	js := `[{"name":"sess","value":"FAKE1","domain":"www.muse.ai"},{"name":"m","value":"FAKE2","domain":".meta.com"}]`
	if _, err := ParseCapture(js, museDomains, now); err != nil {
		t.Fatalf("subdomain capture err=%v want nil", err)
	}
}
