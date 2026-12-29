package router

import (
	"encoding/json"

	"github.com/stickland1101/bridge/internal/client"
	"github.com/stickland1101/bridge/internal/execcap"
)

// logManifestShadow 是 capability manifest 影子对账的生产 caller：
// CandidatesFor 完成 legacy 选择后，用同一批已准入候选重算 manifest
// 硬过滤并写一条 decision 行（Logf，关键词 capability-manifest-shadow）。
// Applied 恒 false、legacy 选择永不被改变；影子样本积累
// false-block=0 后才谈 enforce（另行裁决）。无候选不写行。
func logManifestShadow(out []routingCandidate, bs []client.Backend, req Request) {
	if len(bs) == 0 || len(out) == 0 || req.Require.Empty() {
		return
	}
	ms := make([]execcap.Manifest, 0, len(out))
	for _, x := range out {
		ms = append(ms, execcap.Manifest{
			NodeID:     x.b.Name,
			Kind:       "executor",
			Capability: x.b.EffectiveCapability(x.h),
		})
	}
	row := execcap.ShadowReconcile(bs[0].Name, ms, execcap.ManifestRequirement{
		Kind:       "executor",
		Capability: req.Require,
	})
	raw, err := json.Marshal(row)
	if err != nil {
		Logf("router: capability-manifest-shadow marshal failed: %v", err)
		return
	}
	Logf("router: capability-manifest-shadow %s", raw)
}
