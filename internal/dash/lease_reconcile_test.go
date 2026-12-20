package dash

import (
	"errors"
	"testing"

	"github.com/stickland1101/bridge/internal/sched"
)

func reconcileFixture() (*ThreePoolState, *unifiedDashSources) {
	tp := &ThreePoolState{Sources: []SupplySource{
		{Key: "colab", Total: 2},
		{Key: "kaggle", Total: 1},
		{Key: "modelscope-cn", Total: 1},
		{Key: "modelscope-ai", Total: 0},
	}}
	db := &unifiedDashSources{
		active: true,
		leases: unifiedDomainObs{enabled: true, observed: true},
		colabLeases: []sched.ColabLease{
			{ID: "c1", Kind: sched.LeaseKindColab},
			{ID: "c2", Kind: sched.LeaseKindColab},
			{ID: "k1", Kind: sched.LeaseKindKaggle},
			{ID: "m1", Kind: sched.LeaseKindModelScope},
		},
	}
	return tp, db
}

func poolByName(t *testing.T, r *LeaseReconcile, name string) LeasePoolReconcile {
	t.Helper()
	for _, p := range r.Pools {
		if p.Pool == name {
			return p
		}
	}
	t.Fatalf("pool %q missing in %+v", name, r.Pools)
	return LeasePoolReconcile{}
}

func TestReconcileLeasePoolsMatchesPerPool(t *testing.T) {
	tp, db := reconcileFixture()
	r := reconcileLeasePools(tp, db)
	if r == nil || r.Status != DataSourceStatusOK {
		t.Fatalf("reconcile=%+v want ok", r)
	}
	for _, pool := range []string{"colab", "kaggle", "modelscope"} {
		p := poolByName(t, r, pool)
		if p.Status != DataSourceStatusOK || p.LegacyRows != p.DBRows {
			t.Fatalf("pool %s=%+v want ok legacy==db", pool, p)
		}
	}
	if got := poolByName(t, r, "modelscope").LegacyPools; len(got) != 2 || got[0] != "modelscope-ai" || got[1] != "modelscope-cn" {
		t.Fatalf("modelscope legacy pools=%v", got)
	}
}

func TestReconcileLeasePoolsReportsMismatch(t *testing.T) {
	tp, db := reconcileFixture()
	tp.Sources[3].Total = 1 // modelscope-ai row exists but collect has no DB rows for it
	r := reconcileLeasePools(tp, db)
	if r == nil || r.Status != leaseReconcileMismatch {
		t.Fatalf("reconcile=%+v want mismatch", r)
	}
	ms := poolByName(t, r, "modelscope")
	if ms.Status != leaseReconcileMismatch || ms.LegacyRows != 2 || ms.DBRows != 1 {
		t.Fatalf("modelscope=%+v want legacy=2 db=1 mismatch", ms)
	}
}

func TestReconcileLeasePoolsUnobservedAndErrorNeverZero(t *testing.T) {
	tp, db := reconcileFixture()
	db.leases.observed = false
	r := reconcileLeasePools(tp, db)
	if r == nil || r.Status != DataSourceStatusNoData {
		t.Fatalf("unobserved reconcile=%+v want no_data", r)
	}
	for _, p := range r.Pools {
		if p.Status != DataSourceStatusNoData {
			t.Fatalf("pool %s=%+v want no_data", p.Pool, p)
		}
	}

	db.leases.err = errors.New("read failed")
	r = reconcileLeasePools(tp, db)
	if r == nil || r.Status != DataSourceStatusError {
		t.Fatalf("error reconcile=%+v want error", r)
	}
	for _, p := range r.Pools {
		if p.Status != DataSourceStatusError || p.Detail != "read failed" {
			t.Fatalf("pool %s=%+v want error detail", p.Pool, p)
		}
	}
}

func TestReconcileLeasePoolsDisabledIsAbsent(t *testing.T) {
	tp, db := reconcileFixture()
	db.leases.enabled = false
	if r := reconcileLeasePools(tp, db); r != nil {
		t.Fatalf("disabled reconcile=%+v want nil", r)
	}
	db.leases.enabled = true
	db.active = false
	if r := reconcileLeasePools(tp, db); r != nil {
		t.Fatalf("inactive reconcile=%+v want nil", r)
	}
}
