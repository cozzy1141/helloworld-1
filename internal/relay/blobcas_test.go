package relay

import (
	"bytes"
	"strings"
	"testing"

	"github.com/stickland1101/bridge/internal/blobcaswire"
)

func TestRelayBlobCASHook(t *testing.T) {
	payload := []byte(strings.Repeat("p", 20000))
	// 未配置：恒内联，reference-only 显式报错。
	s := &Server{}
	wb, err := s.EncodeBlobPayload(payload, func(string) bool { return true })
	if err != nil || !bytes.Equal(wb.Data, payload) {
		t.Fatalf("unconfigured must be inline: err=%v", err)
	}
	if _, err := s.ResolveBlobPayload(wb); err != nil {
		t.Fatal(err)
	}
	wb.Data = nil
	if _, err := s.ResolveBlobPayload(wb); err == nil {
		t.Fatal("reference-only without CAS must error")
	}
	if s.BlobHas(wb.Hash) {
		t.Fatal("unconfigured BlobHas must be false")
	}
	// 配置 on：peer 已有 → reference-only，relay 本地 store 可 resolve。
	env := map[string]string{
		blobcaswire.EnvMode: "on",
		blobcaswire.EnvRoot: t.TempDir(),
	}
	bw, err := blobcaswire.FromEnv(func(k string) string { return env[k] })
	if err != nil {
		t.Fatal(err)
	}
	s2 := &Server{cfg: Config{BlobCAS: bw}}
	wb2, err := s2.EncodeBlobPayload(payload, func(string) bool { return true })
	if err != nil || len(wb2.Data) != 0 {
		t.Fatalf("have-case must be reference-only: err=%v data=%d", err, len(wb2.Data))
	}
	if !s2.BlobHas(wb2.Hash) {
		t.Fatal("BlobHas must be true after Put")
	}
	got, err := s2.ResolveBlobPayload(wb2)
	if err != nil || !bytes.Equal(got, payload) {
		t.Fatalf("resolve: err=%v equal=%v", err, bytes.Equal(got, payload))
	}
}
