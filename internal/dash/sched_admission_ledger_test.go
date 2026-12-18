package dash

import (
	"context"
	"strings"
	"testing"

	"github.com/stickland1101/bridge/internal/sched"
)

func TestCollectSchedMissingAdapterDetailFailsLoud(t *testing.T) {
	c, _ := newSchedAdmissionCollector(t)
	logger, buf := captureDashLogger()
	c.schedLogger = logger
	c.schedUsage = func() sched.LocalUsage {
		return sched.LocalUsage{MemAvailMB: 1200, ScanFilter: "全机（测试）", AdapterCount: 2}
	}
	for i := 0; i < 3; i++ {
		c.Refresh(context.Background())
	}
	st := c.Snapshot().Sched
	if st == nil {
		t.Fatal("sched 未采集")
	}
	if st.AdaptersStatus != "no_data" || !strings.Contains(st.AdaptersErr, "detail") {
		t.Fatalf("缺逐进程明细应显式 no_data: %+v", st)
	}
	if st.Admission == nil || st.Admission.AdaptersStatus != "no_data" ||
		!strings.Contains(st.Admission.AdaptersErr, "detail") {
		t.Fatalf("admission 也应显式 no_data: %+v", st.Admission)
	}
	env := envelopeBySource(t, c.Snapshot().DataSources, "sched_adapters")
	if env.Status != DataSourceStatusNoData || !env.Expected {
		t.Fatalf("sched_adapters 信封应为显式 no_data: %+v", env)
	}
	if got := strings.Count(buf.String(), `"event":"sched_admission_calibrate"`); got != 1 {
		t.Fatalf("3 轮 Refresh 应只校准 1 次，实际 %d 次:\n%s", got, buf.String())
	}
	for _, want := range []string{`"fallback":"no_data"`, `"source_status":"no_data"`, `"interval_s":15`} {
		if !strings.Contains(buf.String(), want) {
			t.Fatalf("no_data 校准日志缺少 %s: %s", want, buf.String())
		}
	}
}

func TestCollectSchedShimOnlyIsNotZero(t *testing.T) {
	c, _ := newSchedAdmissionCollector(t)
	logger, buf := captureDashLogger()
	c.schedLogger = logger
	c.schedUsage = func() sched.LocalUsage {
		return sched.LocalUsage{MemAvailMB: 1200, ScanFilter: "全机（测试）", AdapterMB: 80,
			Adapters: []sched.AdapterProc{{PID: 9001, StartTicks: 3, AgeS: 600, RSSMB: 80, Shim: true}}}
	}
	c.Refresh(context.Background())
	st := c.Snapshot().Sched
	if st == nil || st.Admission == nil {
		t.Fatal("sched 未采集")
	}
	if st.LocalAdapters != 0 {
		t.Fatalf("shim 不应占 node adapter 名额: %+v", st)
	}
	if st.AdaptersStatus != "ok" || st.Admission.Shims != 1 ||
		st.Admission.ShimMB != 80 || st.Admission.LedgerMB != 80 {
		t.Fatalf("shim-only admission 应为 ok 且非零: status=%+v admission=%+v", st, st.Admission)
	}
	if !strings.Contains(buf.String(), `"shims":1`) || !strings.Contains(buf.String(), `"shim_mb":80`) {
		t.Fatalf("校准日志缺少 shim 字段: %s", buf.String())
	}
}
