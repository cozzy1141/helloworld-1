package dash

import (
	"encoding/json"
	"strings"
	"testing"
)

// kaggle-removal S1/S4: three_pool state JSON must carry no kaggle
// source or budget residue after removal.
func TestThreePoolStateHasNoKaggleResidue(t *testing.T) {
	st := collectThreePool(Config{}, "", nil)
	raw, err := json.Marshal(st)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(strings.ToLower(string(raw)), "kaggle") {
		t.Fatalf("three_pool state still carries kaggle residue: %s", raw)
	}
	for _, src := range cSources(Config{}) {
		if src.key == "kaggle" {
			t.Fatalf("cSources still lists kaggle source")
		}
	}
}
