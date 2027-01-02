package dash

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// TestProviderStatusEnvelopeStalePoolIsNotOK 覆盖“期望池文件在但已过期”：
// 聚合不能报 ok；必须显式 stale，年龄取期望池（只剩 colab）的真实年龄，
// 并指出过期池。历史 kaggle.json 同样过期也不出信封、不影响判定。
func TestProviderStatusEnvelopeStalePoolIsNotOK(t *testing.T) {
	c, now := providerStatusEnvelopeFixture(t, true, true)
	writeProviderStatus(t, c.cfg.ProviderStatusDir, "colab.json", fmt.Sprintf(
		`{"provider":"colab","kind":"leased","updated_at":%d,"backends":[`+
			`{"name":"colab-a","state":"healthy","health_ok":true,`+
			`"sessions":{"active":2,"max":4}}],"events":[]}`, now-3600))
	writeProviderStatus(t, c.cfg.ProviderStatusDir, "kaggle.json", fmt.Sprintf(
		`{"provider":"kaggle","kind":"leased","updated_at":%d,"backends":[`+
			`{"name":"kaggle-a","state":"healthy","health_ok":true,`+
			`"sessions":{"active":2,"max":4}}],"events":[]}`, now-3600))

	snap := c.Refresh(context.Background())
	if snap.Overview == nil {
		t.Fatal("Refresh 必须带 overview")
	}

	agg := envelopeBySource(t, snap.DataSources, "provider_status")
	if agg.Status == DataSourceStatusOK {
		t.Fatalf("一个期望池已过期时 provider_status 聚合不得为 ok: %+v", agg)
	}
	if agg.Status != DataSourceStatusStale {
		t.Fatalf("过期池聚合应为 stale: %+v", agg)
	}
	if agg.AgeS == nil || *agg.AgeS < 3500 {
		t.Fatalf("聚合年龄应取期望池 colab 的真实年龄（约 3600s）: %+v", agg)
	}
	if !strings.Contains(agg.Detail, "stale=colab") || strings.Contains(agg.Detail, "stale=colab,kaggle") {
		t.Fatalf("聚合明细应只指出过期池 colab: %q", agg.Detail)
	}

	requireNoEnvelope(t, snap.DataSources, "provider_status.kaggle")
	colab := envelopeBySource(t, snap.DataSources, "provider_status.colab")
	if colab.Status != DataSourceStatusStale {
		t.Fatalf("过期 colab 明细应为 stale: %+v", colab)
	}
}

// TestProviderStatusEnvelopeUnknownUpdatedAtHasNoFakeAge 覆盖时间戳未知：
// updated_at=0 且文件 mtime 也不可用时，年龄保持未知（age_s 省略），
// 不能把 now 当成更新时间伪造 age=0。
func TestProviderStatusEnvelopeUnknownUpdatedAtHasNoFakeAge(t *testing.T) {
	c, _ := providerStatusEnvelopeFixture(t, true, true)
	colabPath := filepath.Join(c.cfg.ProviderStatusDir, "colab.json")
	writeProviderStatus(t, c.cfg.ProviderStatusDir, "colab.json",
		`{"provider":"colab","kind":"leased","updated_at":0,"backends":[`+
			`{"name":"colab-a","state":"healthy","health_ok":true,`+
			`"sessions":{"active":2,"max":4}}],"events":[]}`)
	epoch := time.Unix(0, 0)
	if err := os.Chtimes(colabPath, epoch, epoch); err != nil {
		t.Fatal(err)
	}

	snap := c.Refresh(context.Background())
	agg := envelopeBySource(t, snap.DataSources, "provider_status")
	if agg.AgeS != nil || agg.UpdatedAt != 0 {
		t.Fatalf("任一期望池新鲜度未知时聚合不得伪造年龄: %+v", agg)
	}

	colab := envelopeBySource(t, snap.DataSources, "provider_status.colab")
	if colab.AgeS != nil || colab.UpdatedAt != 0 {
		t.Fatalf("未知 updated_at 的池条目不得伪造成 now: %+v", colab)
	}
	requireNoEnvelope(t, snap.DataSources, "provider_status.kaggle")
}

// TestProviderStatusEnvelopeUnrelatedProviderIsNotObserved 覆盖口径：
// 聚合的 observed/age 只能来自期望池（只剩 colab）；无关 provider 文件
// （如 acme resident）不能让期望池缺失的聚合看起来“已观测且新鲜”。
func TestProviderStatusEnvelopeUnrelatedProviderIsNotObserved(t *testing.T) {
	c, now := providerStatusEnvelopeFixture(t, false, false)
	writeProviderStatus(t, c.cfg.ProviderStatusDir, "acme.json", fmt.Sprintf(
		`{"provider":"acme","kind":"resident","updated_at":%d,"backends":[`+
			`{"name":"acme-a","state":"healthy","health_ok":true}],"events":[]}`, now-10))

	snap := c.Refresh(context.Background())
	agg := envelopeBySource(t, snap.DataSources, "provider_status")
	if agg.Observed {
		t.Fatalf("无关 provider 不能让聚合变成已观测: %+v", agg)
	}
	if agg.AgeS != nil {
		t.Fatalf("期望池全缺时不得借无关 provider 的 updated_at 报年龄: %+v", agg)
	}
	if agg.Status != DataSourceStatusNoData {
		t.Fatalf("期望池全缺时聚合应为 no_data: %+v", agg)
	}
	if !strings.Contains(agg.Detail, "missing=colab") || strings.Contains(agg.Detail, "missing=colab,kaggle") {
		t.Fatalf("聚合明细应只指出缺 colab: %q", agg.Detail)
	}
	requireNoEnvelope(t, snap.DataSources, "provider_status.kaggle")
}
