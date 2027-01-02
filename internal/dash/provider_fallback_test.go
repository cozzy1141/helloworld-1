package dash

import (
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// S6/S8: provider_fallback 徽标条目——未注入中性 no_data 禁 Error,
// 全挂 error 红, fallback degraded 带生效 provider 名。
func TestProviderFallbackEnvelopeStates(t *testing.T) {
	now := time.Now().Unix()
	env := providerFallbackEnvelope(filepath.Join(t.TempDir(), "missing.db"), now)
	if env.Source != "provider_fallback" || env.Status != DataSourceStatusNoData ||
		env.Error != "" || !strings.Contains(env.Detail, "未注入") {
		t.Fatalf("neutral no_data want, got %+v", env)
	}
}
