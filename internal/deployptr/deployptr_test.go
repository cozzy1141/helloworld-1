package deployptr

import "testing"

func ok() Candidate { return Candidate{SHA: "abc", Digest: "sha256:deadbeef", CIOk: true, TrafficOK: true, DiskOK: true} }

func TestFlip(t *testing.T) {
	cur := Pointer{SHA: "old", Digest: "sha256:00", Train: "A"}
	p, r := Flip(cur, ok())
	if r != "flipped" || p.SHA != "abc" || p.Train != "B" || p.Digest != "sha256:deadbeef" {
		t.Fatalf("%+v %s", p, r)
	}
	p2, _ := Flip(p, Candidate{SHA: "def", Digest: "sha256:11", CIOk: true, TrafficOK: true, DiskOK: true})
	if p2.Train != "A" {
		t.Fatalf("train %s", p2.Train)
	}
	// unknown train starts A
	p3, _ := Flip(Pointer{}, ok())
	if p3.Train != "A" {
		t.Fatalf("train %s", p3.Train)
	}
}
func TestFlipGates(t *testing.T) {
	cur := Pointer{SHA: "old", Digest: "sha256:00", Train: "B"}
	cases := []struct {
		mut  func(*Candidate)
		want string
	}{
		{func(c *Candidate) { c.SHA = "" }, "missing_sha"},
		{func(c *Candidate) { c.Digest = "" }, "missing_digest_pin"},
		{func(c *Candidate) { c.Digest = "sha256:" }, "missing_digest_pin"},
		{func(c *Candidate) { c.Digest = "latest" }, "missing_digest_pin"},
		{func(c *Candidate) { c.CIOk = false }, "ci_not_ok"},
		{func(c *Candidate) { c.TrafficOK = false }, "traffic_budget"},
		{func(c *Candidate) { c.DiskOK = false }, "disk_budget"},
		{func(c *Candidate) { c.SHA = "old"; c.Digest = "sha256:00" }, "noop_same_pointer"},
	}
	for _, tc := range cases {
		c := ok()
		tc.mut(&c)
		p, r := Flip(cur, c)
		if r != tc.want || p != cur {
			t.Fatalf("want %s got %s %+v", tc.want, r, p)
		}
	}
	// same SHA different digest flips
	c := ok(); c.SHA = "old"
	if _, r := Flip(cur, c); r != "flipped" { t.Fatal(r) }
	c = ok(); c.Digest = "sha256:00"
	if _, r := Flip(cur, c); r != "flipped" { t.Fatal(r) }
}
func TestNextTrain(t *testing.T) {
	if NextTrain("A") != "B" || NextTrain("B") != "A" || NextTrain("") != "A" || NextTrain("X") != "A" {
		t.Fatal("train")
	}
}
func TestRollback(t *testing.T) {
	cur := Pointer{SHA: "new", Digest: "sha256:11", Train: "B"}
	prev := Pointer{SHA: "old", Digest: "sha256:00", Train: "A"}
	p, r := Rollback(cur, prev)
	if r != "rolled_back" || p != prev { t.Fatalf("%+v %s", p, r) }
	for _, bad := range []Pointer{{}, {SHA: "old"}, {SHA: "old", Digest: "sha256:"}, {SHA: "new", Digest: "sha256:00"}} {
		p, r := Rollback(cur, bad)
		if p != cur || r == "rolled_back" { t.Fatalf("%+v %s", p, r) }
	}
	if _, r := Rollback(cur, Pointer{SHA: "new", Digest: "sha256:99"}); r != "noop_same_pointer" { t.Fatal(r) }
}
