package relay

import "testing"

// kaggle-removal batch3 S3/S4: backends.json 残留 kaggle* 条目不进 relay
// 后端表（不监听、不注册），其余后端照常；整份文件不因残留判坏。
func TestKaggleRemovalBatch3BackendsFileDropsRemoved(t *testing.T) {
	raw := []byte(`{"backends":[
		{"name":"device-a","url":"http://127.0.0.1:19001"},
		{"name":"kaggle","url":"http://127.0.0.1:19002","kind":"kaggle"},
		{"name":"kaggle-balsercamps-2","url":"http://127.0.0.1:19003"},
		{"name":"Kaggle-Probe","url":"http://127.0.0.1:19004"},
		{"name":"colab-1","url":"http://127.0.0.1:19005","kind":"colab"}
	]}`)
	specs, err := parseBackendsFile(raw)
	if err != nil {
		t.Fatalf("残留条目不应整份判坏: %v", err)
	}
	if len(specs) != 2 {
		t.Fatalf("kaggle* 应全部摘掉，剩 device-a/colab-1: %+v", specs)
	}
	for _, sp := range specs {
		if sp.Name == "kaggle" || len(sp.Name) >= 6 && (sp.Name[:6] == "kaggle" || sp.Name[:6] == "Kaggle") {
			t.Fatalf("残留后端进表: %+v", sp)
		}
	}
}
