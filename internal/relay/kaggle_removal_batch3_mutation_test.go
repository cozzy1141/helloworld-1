package relay

import "testing"

func TestKaggleRemovalBatch3IsRemovedBackendName(t *testing.T) {
	cases := map[string]bool{
		"kaggle": true, "kaggle-1": true, "KAGGLE_x": true, " kaggle-probe ": true,
		"": false, "device-a": false, "colab": false, "my-kaggle": false, "kagg": false,
	}
	for name, want := range cases {
		if got := IsRemovedBackendName(name); got != want {
			t.Fatalf("IsRemovedBackendName(%q)=%v want %v", name, got, want)
		}
	}
}

func TestKaggleRemovalBatch3BackendsFileKindProviderOnly(t *testing.T) {
	raw := []byte(`{"backends":[
		{"name":"leased-1","url":"http://127.0.0.1:19011","kind":"kaggle"},
		{"name":"leased-2","url":"http://127.0.0.1:19012","provider":"kaggle"},
		{"name":"leased-3","url":"http://127.0.0.1:19013","kind":"leased","provider":"colab"},
		{"name":"leased-4","url":"http://127.0.0.1:19014","kind":"Kaggle","provider":"x"},
		{"name":"leased-5","url":"http://127.0.0.1:19015","provider":"KAGGLE"}
	]}`)
	specs, err := parseBackendsFile(raw)
	if err != nil {
		t.Fatal(err)
	}
	if len(specs) != 1 || specs[0].Name != "leased-3" {
		t.Fatalf("kind/provider 命中应摘掉，只剩 leased-3: %+v", specs)
	}
}
