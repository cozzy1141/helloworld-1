package dash

import (
	"reflect"
	"testing"

	"github.com/stickland1101/bridge/internal/supplyread"
)

func TestRemovedSourceText(t *testing.T) {
	cases := []struct{ in, want string }{
		{"", ""},
		{"colab ok", "colab ok"},
		{"kaggle", "已移除源"},
		{"Kaggle-1 down", "已移除源-1 down"},
		{"KAGGLE KAGGLE", "已移除源 已移除源"},
		{"xkagglex", "x已移除源x"},
		{"kaggl", "kaggl"},
		{"k", "k"},
		{"kkaggle", "k已移除源"},
		{"a kaggle b kaggle c", "a 已移除源 b 已移除源 c"},
	}
	for _, tc := range cases {
		if got := sanitizeRemovedSourceText(tc.in); got != tc.want {
			t.Fatalf("sanitize(%q)=%q want %q", tc.in, got, tc.want)
		}
		wantContains := tc.in != tc.want
		if got := containsRemovedSourceText(tc.in); got != wantContains {
			t.Fatalf("contains(%q)=%v want %v", tc.in, got, wantContains)
		}
	}
}

func TestFilterRemovedSupplyAlertsAndNames(t *testing.T) {
	alerts := filterRemovedSupplyAlerts([]supplyread.Alert{
		{DedupeKey: "pool_agents_low:kaggle", Object: "kaggle", Summary: "x"},
		{DedupeKey: "pool_agents_low:colab", Object: "colab", Summary: "kaggle mentioned"},
		{DedupeKey: "disk_free_low:disk", Object: "disk", Summary: "disk low"},
	})
	if len(alerts) != 1 || alerts[0].Object != "disk" {
		t.Fatalf("alerts=%+v want only disk", alerts)
	}
	if got := filterRemovedSupplyAlerts(nil); len(got) != 0 {
		t.Fatalf("nil alerts=%v want empty", got)
	}
	names := filterRemovedNames([]string{"kaggle-1", "resident-1", "Kaggle", "colab-1"})
	if len(names) != 2 || names[0] != "resident-1" || names[1] != "colab-1" {
		t.Fatalf("names=%v", names)
	}
	if got := filterRemovedNames(nil); len(got) != 0 {
		t.Fatalf("nil names=%v want empty", got)
	}
}

func TestSanitizeRelayAndSnapshotNil(t *testing.T) {
	sanitizeRelayState(nil)            // 不崩
	sanitizeSnapshotRemovedSource(nil, nil)
	st := &RelayState{Groups: []RelayGroup{{
		Members: []string{"kaggle-1"}, Backends: []string{"kaggle-1", "r1"},
		Reason: "kaggle drained",
		BackendStates: []RelayBackendState{{Name: "kaggle-1"}, {Name: "r1", Reject: "kaggle no"}},
	}}}
	sanitizeRelayState(st)
	g := st.Groups[0]
	if len(g.Members) != 0 || len(g.Backends) != 1 || g.Reason != "已移除源 drained" {
		t.Fatalf("relay sanitize=%+v", g)
	}
	if len(g.BackendStates) != 1 || g.BackendStates[0].Reject != "已移除源 no" {
		t.Fatalf("backend states=%+v", g.BackendStates)
	}
}

type fix3WalkInner struct {
	Name string
	Tags map[string]string
}

type fix3WalkOuter struct {
	Inner  *fix3WalkInner
	List   []fix3WalkInner
	Any    any
	NilPtr *fix3WalkInner
	NilMap map[string]string
	Count  int
	hidden string
}

func TestSanitizeRemovedSourceValueWalker(t *testing.T) {
	out := &fix3WalkOuter{
		Inner: &fix3WalkInner{Name: "kaggle-1", Tags: map[string]string{"kaggle": "x", "colab": "kaggle busy"}},
		List:  []fix3WalkInner{{Name: "colab-1"}},
		Any:   "kaggle via interface",
		Count: 3,
	}
	sanitizeRemovedSourceValue(reflect.ValueOf(out))
	if out.Inner.Name != "已移除源-1" {
		t.Fatalf("inner name=%q", out.Inner.Name)
	}
	if _, ok := out.Inner.Tags["kaggle"]; ok || out.Inner.Tags["colab"] != "已移除源 busy" {
		t.Fatalf("tags=%v", out.Inner.Tags)
	}
	if out.List[0].Name != "colab-1" || out.Count != 3 {
		t.Fatalf("untouched fields changed: %+v", out)
	}
	// interface 内的 string 不可写：原样保留不崩（Snapshot 无此形态）。
	if out.Any != "kaggle via interface" {
		t.Fatalf("any=%v", out.Any)
	}
}

// 脱敏只改呈现副本，不污染采集缓存中的历史行（共享 map/slice 深拷贝）。
func TestFix3SnapshotSanitizeDoesNotMutateCache(t *testing.T) {
	c := fix3Collector()
	snap := c.Snapshot()
	if _, ok := snap.Tasks[0].RejectedCode["kaggle"]; ok {
		t.Fatalf("presented rejected_code still has removed key: %v", snap.Tasks[0].RejectedCode)
	}
	if c.snap.Tasks[0].RejectedCode["kaggle"] != "quota" {
		t.Fatalf("cache rejected_code mutated: %v", c.snap.Tasks[0].RejectedCode)
	}
	if c.snap.Sessions[0].Events[0].Reason != "kaggle backend lost" {
		t.Fatalf("cache session event mutated: %+v", c.snap.Sessions[0].Events[0])
	}
	if c.snap.Sessions[0].Reason != "Kaggle lease expired on kaggle-1" {
		t.Fatalf("cache session mutated: %+v", c.snap.Sessions[0])
	}
}
